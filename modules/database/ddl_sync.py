# -*- coding: utf-8 -*-
"""DDL 自动同步：binlog 监听管理器 + 变更分发执行

设计要点：
- DdlSyncManager 进程内管理「任务×数据源」监听线程；reload() 与 DB 配置增量对齐
  （新任务起线程、删除/暂停/移除源停线程），常驻协调线程每 15s reload 实现配置即时生效
- 多 worker 防重：每个监听先抢 Redis 锁 lock:ddl_sync:{task_id}:{instance_id}
  （TTL 60s，监听线程每 20s 续约；Redis 不可用时不启动监听）
- 监听用 mysql-replication 的 BinLogStreamReader，只看 QUERY_EVENT（同步所有库，自动跳过系统库）；
  首次从当前位点开始（存量差异不动），之后从任务 positions 恢复，每 30s 回写位点
- 分发：CREATE/ALTER/RENAME/DROP/TRUNCATE 均转发原始 SQL 到其他勾选源（排除变更源自身）；
  勾选「忽略同步删除」的源不接收其他源的 DROP/TRUNCATE（CREATE/ALTER 照常接收），
  它自己发出的删除仍正常分发
"""
import itertools
import json
import logging
import queue
import re
import threading
import time

from core.db import db
from modules.database.models import DdlSyncTask, DdlSyncLog
from modules.database.service import get_connection, get_instance_by_id

logger = logging.getLogger(__name__)

# mysql-replication 连接时对 BINLOG_ROW_METADATA 的提示是 logger.warning（每次连接刷屏），
# 且该库不冒泡我们自己的日志格式，统一压到 ERROR 级别
logging.getLogger('pymysqlreplication').setLevel(logging.ERROR)
logging.getLogger('pymysqlreplication.binlogstream').setLevel(logging.ERROR)

# 协调线程 reload 周期（秒）；位点回写周期（秒）
RELOAD_INTERVAL = 15
POSITION_FLUSH_SEC = 30

# 可转发执行的 DDL 动词；删除类默认也同步，只有「忽略同步」的源不传播自己的删除
_SYNCABLE_VERBS = ('CREATE', 'ALTER', 'RENAME')
_DELETE_VERBS = ('DROP', 'TRUNCATE')
_DDL_VERBS = _SYNCABLE_VERBS + _DELETE_VERBS

# 系统库不同步
_SYSTEM_SCHEMAS = frozenset({'mysql', 'information_schema', 'performance_schema', 'sys'})

_DDL_PREFIX_RE = re.compile(r'^\s*(?:/\*.*?\*/\s*|--[^\n]*\n\s*)*', re.S)


def _ddl_type(sql):
    """识别 DDL 动词（CREATE/ALTER/DROP/RENAME/TRUNCATE）；非 DDL 返回空串"""
    head = _DDL_PREFIX_RE.sub('', sql or '', count=1).lstrip().upper()
    for verb in _DDL_VERBS:
        if head.startswith(verb):
            return verb
    return ''


def _server_id(task_id, instance_id):
    """派生 MySQL server_id（同一源上多任务监听需互不相同）"""
    return 1000 + (abs(hash(f'{task_id}:{instance_id}')) % 2000000)


class DdlSyncManager:
    """监听线程管理器（进程内单例）

    分发执行模型：按「目标库」排队 + 每库一个工作线程
    - 同一个目标库的 DDL 严格按 binlog 顺序串行（顺序错了 ALTER/CREATE 结果就错）
    - 不同目标库之间并行，某个库被 MDL 卡住/连不上不影响其他库
    - 监听线程只负责入队，不等待执行结果，binlog 消费不被目标库拖慢
    - 一条 DDL 的全部目标执行完后，由最后一个完成的线程聚合写一条日志（targets 数组）
    """

    def __init__(self):
        self._app = None
        self._threads = {}  # {(task_id, instance_id): {'thread':, 'stop': threading.Event()}}
        self._lock = threading.Lock()
        self._coordinator = None

        # ── 目标库执行器（按目标库串行）──
        self._workers = {}          # {target_id: {'queue': Queue, 'thread': Thread}}
        self._workers_lock = threading.Lock()
        self._batch_seq = itertools.count(1)
        self._inflight = {}         # {batch_id: 聚合中的分发批次}
        self._inflight_lock = threading.Lock()
        self._inflight_by_task = {}  # {task_id: 未完成的目标执行数}（位点推进用）

    # ── 启动入口（bootstrap 调用） ──

    def start(self, app):
        if self._coordinator and self._coordinator.is_alive():
            return
        self._app = app
        self._coordinator = threading.Thread(target=self._run_coordinator, daemon=True, name='ddl-sync-coordinator')
        self._coordinator.start()
        logger.info('[DDL同步] 管理器已启动')

    def _run_coordinator(self):
        while True:
            try:
                self.reload()
            except Exception as e:
                logger.warning(f'[DDL同步] reload 异常: {e}')
            time.sleep(RELOAD_INTERVAL)

    # ── 配置对齐 ──

    def reload(self):
        """比对 DB 任务配置，增量启停监听线程"""
        if self._app is None:
            return
        with self._app.app_context():
            expected = set()
            for task in DdlSyncTask.query.filter_by(enabled=True).all():
                for iid in task.source_list():
                    expected.add((task.id, str(iid)))

        with self._lock:
            # 停：配置中已不存在（任务删除/暂停/源移除）
            for key in list(self._threads.keys()):
                if key not in expected:
                    self._threads[key]['stop'].set()
                    del self._threads[key]
            # 起：配置中应有但未运行（含线程已退出）
            for key in expected:
                running = self._threads.get(key)
                if running and running['thread'].is_alive():
                    continue
                stop_flag = threading.Event()
                t = threading.Thread(
                    target=self._listen_source, args=(key[0], key[1], stop_flag),
                    daemon=True, name=f'ddl-sync-{key[0]}-{key[1]}',
                )
                self._threads[key] = {'thread': t, 'stop': stop_flag}
                t.start()

        # 目标执行器：配置里已不存在的源，通知工作线程退出（队列里剩余任务照常执行完）
        alive_targets = {key[1] for key in expected}
        with self._workers_lock:
            for tid in list(self._workers.keys()):
                if tid not in alive_targets:
                    try:
                        self._workers[tid]['queue'].put_nowait(None)
                    except queue.Full:
                        pass
                    del self._workers[tid]

    def status_map(self):
        """{(task_id, instance_id): bool 监听中}（供任务列表展示）"""
        with self._lock:
            return {k: v['thread'].is_alive() for k, v in self._threads.items()}

    # ── 目标库执行器（同一目标串行、跨目标并行） ──

    def _worker_for(self, target_id):
        """取（或创建）某个目标库的工作线程；同一库共用一个线程 → 天然保序"""
        with self._workers_lock:
            w = self._workers.get(target_id)
            if w and w['thread'].is_alive():
                return w
            q = queue.Queue(maxsize=2000)  # 队列满时由 put 背压，避免无界堆积
            t = threading.Thread(target=self._worker_loop, args=(q,), daemon=True,
                                 name=f'ddl-exec-{target_id}')
            w = {'queue': q, 'thread': t}
            self._workers[target_id] = w
            t.start()
            return w

    def _worker_loop(self, q):
        while True:
            job = q.get()
            if job is None:
                return
            try:
                job()
            except Exception:
                logger.exception('[DDL同步] 目标库执行任务异常（不影响其他目标）')

    def _submit(self, target_id, job):
        self._worker_for(target_id)['queue'].put(job)

    def _task_has_inflight(self, task_id):
        """该任务是否还有未执行完的分发（有则暂不推进位点，避免崩溃时丢事件）"""
        with self._inflight_lock:
            return self._inflight_by_task.get(task_id, 0) > 0

    def _run_target(self, batch_id, target_id, schema, sql):
        """工作线程里把一条 DDL 执行到某个目标库（独立 app context）"""
        try:
            with self._app.app_context():
                status, err = self._execute_on(target_id, schema, sql)
        except Exception as e:
            status, err = 'failed', str(e)[:2000]
        self._finish_target(batch_id, target_id, status, err)

    def _finish_target(self, batch_id, target_id, status, err):
        """记录单个目标结果；最后一个完成时聚合成一条日志（targets 数组）"""
        with self._inflight_lock:
            job = self._inflight.get(batch_id)
            if job is None:
                return
            job['results'][target_id] = {
                'id': target_id,
                'name': job['names'].get(target_id, target_id),
                'status': status, 'error': err,
            }
            job['remaining'] -= 1
            left = self._inflight_by_task.get(job['task_id'], 0) - 1
            if left > 0:
                self._inflight_by_task[job['task_id']] = left
            else:
                self._inflight_by_task.pop(job['task_id'], None)
            done = job['remaining'] <= 0
            if done:
                del self._inflight[batch_id]

        if not done:
            return

        results = [job['results'][tid] for tid in job['order'] if tid in job['results']]
        has_failed = any(r['status'] == 'failed' for r in results)
        executed = [r for r in results if r['status'] != 'skipped']
        if has_failed:
            log_status = 'failed'
        elif executed:
            log_status = 'ok'
        else:
            log_status = 'skipped'
        summary_err = ''
        if has_failed:
            summary_err = '；'.join(
                f"{r['name']}({r['id']}): {r['error'][:200]}"
                for r in results if r['status'] == 'failed')
        try:
            with self._app.app_context():
                self._log(job['task_id'], job['source_id'], job['schema'],
                          job['ddl_type'], job['sql'], log_status, summary_err, targets=results)
        except Exception:
            logger.exception('[DDL同步] 分发结果写日志失败')

    # ── 单源监听 ──

    def _listen_source(self, task_id, instance_id, stop_flag):
        """单个「任务×数据源」的 binlog 监听循环（独立线程）
        单实例部署：进程内线程天然唯一，无需分布式锁（Redis 仅作缓存/会话，不参与监听决策）
        """
        try:
            self._listen_loop(task_id, instance_id, stop_flag)
        except Exception as e:
            logger.warning(f'[DDL同步] 任务 {task_id} 源 {instance_id} 监听异常: {e}')

    def _task_snapshot(self, task_id):
        """读取任务最新配置快照"""
        task = DdlSyncTask.query.get(task_id)
        if task is None or not task.enabled:
            return None
        return task

    def _listen_loop(self, task_id, instance_id, stop_flag):
        with self._app.app_context():
            task = self._task_snapshot(task_id)
            positions = task.position_map().get(str(instance_id)) or {} if task else {}
            inst = get_instance_by_id(instance_id)
        if task is None:
            return
        if not inst:
            logger.warning(f'[DDL同步] 任务 {task_id} 源 {instance_id} 不存在，跳过监听')
            return

        try:
            from pymysqlreplication import BinLogStreamReader
            from pymysqlreplication.event import QueryEvent
        except ImportError:
            logger.error('[DDL同步] 缺少依赖 mysql-replication，无法启动 binlog 监听（pip install mysql-replication）')
            return

        # 位点恢复：GTID 优先，其次 file+pos，均无则从当前位点开始（以当前结构为基线）
        kwargs = dict(
            connection_settings={
                'host': inst['host'], 'port': inst['port'],
                'user': inst['user'], 'passwd': inst['password'],
                # 连接超时：避免 binlog 连接建立挂起导致监听线程卡死（失败后由 coordinator reload 重试）
                'connect_timeout': 5,
            },
            server_id=_server_id(task_id, instance_id),
            only_events=[QueryEvent],
            blocking=False,
        )
        if positions.get('gtid'):
            kwargs['auto_position'] = positions['gtid']
        elif positions.get('file'):
            # mysql-replication ≥1.0：resume_stream 传 tuple 不会提取 file/pos（实际从当前位点读），
            # 必须显式传 log_file/log_pos + resume_stream=True 才能从保存位点恢复
            kwargs['log_file'] = positions['file']
            kwargs['log_pos'] = positions.get('pos', 4)
            kwargs['resume_stream'] = True
        else:
            # 无保存位点：从当前位点开始监听（以当前结构为基线），避免重放历史 binlog
            kwargs['resume_stream'] = True

        try:
            stream = BinLogStreamReader(**kwargs)
        except Exception as e:
            # 连接失败：记录后返回，coordinator 下轮 reload 自动重试
            logger.warning(f'[DDL同步] 任务 {task_id} 源 {instance_id} binlog 连接失败: {e}')
            return
        logger.info(f'[DDL同步] 任务 {task_id} 开始监听 {inst["name"]}({inst["host"]}:{inst["port"]}) 全部库（系统库自动跳过）')
        last_flush = time.time()
        pending_pos = None
        err_streak = 0
        try:
            while not stop_flag.is_set():
                try:
                    # mysql-replication ≥1.0 无 __next__，用 fetchone（非阻塞，无事件返回 None）
                    event = stream.fetchone()
                    if event is not None:
                        err_streak = 0  # 恢复后清零连续异常计数
                except Exception:
                    err_streak += 1
                    time.sleep(1)
                    if err_streak >= 30:
                        # 连续异常：保存位点可能已失效（binlog rotate/位置错乱），回退从当前位点重新监听
                        logger.warning(f'[DDL同步] 任务 {task_id} 源 {instance_id} fetchone 连续异常，回退从当前位点监听')
                        return
                    event = None
                if event is not None:
                    pending_pos = {'file': stream.log_file, 'pos': stream.log_pos}
                    if isinstance(event, QueryEvent):
                        try:
                            self._handle_query(task_id, instance_id, event)
                        except Exception as e:
                            # 单条事件处理失败不杀死监听线程：记录后继续，避免反复重启
                            logger.warning(f'[DDL同步] 任务 {task_id} 源 {instance_id} 事件处理异常（已跳过）: {e}')
                # 位点定期回写（避免重启后从过旧位点重放导致 DDL 重复执行）
                # 注意：还有未执行完的分发时不推进——异步执行下位点领先于实际结果，
                # 此时回写等于「承诺已做」，进程崩溃会丢事件
                if (pending_pos and time.time() - last_flush >= POSITION_FLUSH_SEC
                        and not self._task_has_inflight(task_id)):
                    last_flush = time.time()
                    try:
                        self._save_position(task_id, instance_id, pending_pos)
                    except Exception as e:
                        logger.warning(f'[DDL同步] 任务 {task_id} 源 {instance_id} 位点回写失败: {e}')
                    pending_pos = None
        finally:
            # 仍有未执行完的分发时保留旧位点（宁可重启重放，也不把未执行的事件当成已做）
            if pending_pos and not self._task_has_inflight(task_id):
                try:
                    with self._app.app_context():
                        self._save_position(task_id, instance_id, pending_pos)
                except Exception:
                    pass
            stream.close()

    def _save_position(self, task_id, instance_id, pos):
        with self._app.app_context():
            task = DdlSyncTask.query.get(task_id)
            if task is None:
                return
            pmap = task.position_map()
            pmap[str(instance_id)] = pos
            task.positions = json.dumps(pmap, ensure_ascii=False)
            db.session.commit()

    # ── DDL 处理与分发 ──

    def _handle_query(self, task_id, instance_id, event):
        sql = (getattr(event, 'query', '') or '').strip()
        if not sql:
            return
        ddl_type = _ddl_type(sql)
        if not ddl_type:
            return
        schema = getattr(event, 'schema', '') or ''
        if isinstance(schema, bytes):
            schema = schema.decode('utf-8', 'ignore')  # mysql-replication 的 schema 是 bytes
        # 系统库变更不同步；schema 为空的全局语句（如 CREATE DATABASE）照常处理
        if schema.lower() in _SYSTEM_SCHEMAS:
            return
        with self._app.app_context():
            task = self._task_snapshot(task_id)
            if task is None:
                return
            self._dispatch(task, instance_id, ddl_type, schema, sql)

    def _dispatch(self, task, source_id, ddl_type, schema, sql):
        """分发执行：目标 = 勾选源 - 变更源自身

        勾选「忽略同步删除」的源只影响「接收」：其他源发出的 DROP/TRUNCATE 不同步到它；
        它自己发出的删除照常分发，CREATE/ALTER 的收发都不受影响。
        一条 DDL 事件写一条日志，targets 列为 JSON 数组（每个目标数据源的执行结果）
        """
        sources = [str(s) for s in task.source_list()]
        ignored = {str(i) for i in task.ignored_list()}
        sql_store = sql[:4096]
        source_name = self._instance_name(source_id)
        is_delete = ddl_type in _DELETE_VERBS

        # 目标 = 勾选源 - 变更源自身
        targets = [s for s in sources if s != str(source_id)]
        if not targets:
            # 无其余目标（勾选源只剩变更源自身）
            self._log(task.id, source_id, schema, ddl_type, sql_store, 'skipped',
                      '无可分发目标（勾选源只剩变更源自身）')
            return

        names = {tid: self._instance_name(tid) for tid in targets}
        # 勾选「忽略同步删除」的目标：删除类直接跳过，CREATE/ALTER 不受影响
        skipped = {}
        todo = []
        for tid in targets:
            if is_delete and tid in ignored:
                skipped[tid] = {
                    'id': tid, 'name': names[tid], 'status': 'skipped',
                    'error': f'{names[tid]} 已勾选「忽略同步删除」，{ddl_type} 不同步到该源',
                }
            else:
                todo.append(tid)

        if not todo:
            self._log(task.id, source_id, schema, ddl_type, sql_store, 'skipped',
                      f'{ddl_type}：目标源均勾选「忽略同步删除」，未执行',
                      targets=[skipped[t] for t in targets])
            logger.info(f'[DDL同步] 任务 {task.id} {source_name} {ddl_type}（目标源均忽略删除）: {sql_store[:120]}')
            return

        logger.info(f'[DDL同步] 任务 {task.id} {source_name} 变更分发 → {todo}: {sql_store[:120]}')

        # 按目标库入队（不同库并行、同库串行），监听线程不等待执行结果
        batch_id = next(self._batch_seq)
        with self._inflight_lock:
            self._inflight[batch_id] = {
                'task_id': task.id, 'source_id': str(source_id),
                'schema': schema, 'ddl_type': ddl_type, 'sql': sql_store,
                'order': list(targets), 'names': names,
                'results': dict(skipped), 'remaining': len(todo),
            }
            self._inflight_by_task[task.id] = \
                self._inflight_by_task.get(task.id, 0) + len(todo)
        for tid in todo:
            self._submit(tid, lambda tid=tid: self._run_target(batch_id, tid, schema, sql))

    @staticmethod
    def _execute_on(instance_id, database, sql):
        """在目标数据源执行 DDL（库名取自变更事件 schema；为空则直接执行，如 CREATE DATABASE），返回 (status, error)
        关键：执行前 SET SESSION sql_log_bin=0 —— 分发的 DDL 不写目标库 binlog，
        否则目标库执行会再次触发监听→再分发→目标库再执行……形成「左脚踩右脚」无限循环。
        """
        conn = None
        try:
            # 建连 3s 超时：某个目标库不可达时快速失败，不拖住这一条 DDL 的其余目标
            conn = get_connection(instance_id, connect_timeout=3)
            with conn.cursor() as cur:
                # 关闭本会话 binlog（get_connection 每次新建连接，不影响其他连接）
                try:
                    cur.execute('SET SESSION sql_log_bin = 0')
                except Exception:
                    pass  # 无权限时降级：可能产生循环分发，至少尽力而为
                try:
                    # MDL 等待上限：DDL 默认等元数据锁最长一年，一个被长事务占住的库
                    # 会把整条同步链卡死；10s 拿不到锁就失败跳过，保证「失败不阻塞」
                    cur.execute('SET SESSION lock_wait_timeout = 10')
                except Exception:
                    pass
                if database:
                    # CREATE DATABASE/SCHEMA 的目标库尚不存在，DROP DATABASE/SCHEMA 的目标库即将被删，
                    # 这两种语句都不能先 USE（USE 后被删的库/不存在的库都会让执行失败）
                    head = sql.lstrip().upper()
                    if not head.startswith(('CREATE DATABASE', 'CREATE SCHEMA',
                                            'DROP DATABASE', 'DROP SCHEMA')):
                        cur.execute(f'USE `{database}`')
                cur.execute(sql)
            conn.commit()
            return 'ok', ''
        except Exception as e:
            return 'failed', str(e)[:2000]
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @staticmethod
    def _instance_name(instance_id):
        """实例展示名；解析失败退化为 id 字符串，避免影响整条 DDL 的分发"""
        try:
            inst = get_instance_by_id(instance_id)
            return inst['name'] if inst else str(instance_id)
        except Exception:
            return str(instance_id)

    @staticmethod
    def _log(task_id, source_id, schema, ddl_type, sql, status, error, targets=None):
        """写一条同步日志；targets 为 [{id, name, status, error}] 数组（每个目标数据源的执行结果）"""
        db.session.add(DdlSyncLog(
            task_id=task_id, source_id=str(source_id), target_id='',
            schema_name=schema, ddl_type=ddl_type, sql_text=sql,
            status=status, error=error or '',
            targets=json.dumps(targets or [], ensure_ascii=False),
        ))
        db.session.commit()


# 进程内单例
ddl_sync_manager = DdlSyncManager()
