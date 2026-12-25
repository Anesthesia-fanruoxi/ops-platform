# Docker 镜像构建发布流程

> 触发方式：用户说「build 新 tag」时按本流程执行；镜像仓库 `hub.hzbxhd.com/middleware/ops-platform`

## 构建流程（固定顺序）

1. **提交推送代码**（构建前必须）
   - `git add <具体目录>`（modules static templates 等，禁用 `git add -A`，根目录 nul 是 Windows 残留垃圾勿提交）
   - commit（中文描述本轮改动）→ push
2. **版本递增**：读下方「镜像记录表」最新版本，小版本 +1（如 1.18 → 1.19；主版本变更需用户明确指定）
3. **构建镜像**
   ```
   docker build -t hub.hzbxhd.com/middleware/ops-platform:{新tag} .
   ```
   - 基础镜像 python:3.12-slim；未改 Dockerfile 时基础层/apt/pip 层全部命中缓存，仅 COPY 层重建，约几秒完成
4. **推送镜像**
   ```
   docker push hub.hzbxhd.com/middleware/ops-platform:{新tag}
   ```
5. **回填记录**：将新版本追加到下方记录表（版本 / 日期 / 变更摘要 / commit / digest）
6. **清理旧镜像**：删除镜像仓库中超出最近 3 个版本的旧 tag 及残留本体（以记录表版本序为依据，保留最新 3 个），通过 Harbor API 删除
7. **清理本机历史镜像**：本机不保留历史版本（已推送 Harbor），`docker rmi` 删除除最新 tag 外的本机 ops-platform 镜像，`docker image prune -f` 清理悬空层

## 镜像仓库清理（Harbor API）

凭据取本机 docker 登录态（`~/.docker/config.json`；`credsStore=desktop` 时经 `docker-credential-desktop get` 获取，不外泄）：

```
# 列出全部 artifact（含无 tag 的）
GET    {harbor}/api/v2.0/projects/middleware/repositories/ops-platform/artifacts?with_tag=true&page_size=100
# 删除指定 tag（仅删标签引用）
DELETE {harbor}/api/v2.0/projects/middleware/repositories/ops-platform/artifacts/{digest}/tags/{tag}
# 删除 artifact 本体（删 tag 后残留的 untagged 项需再删本体，界面才真正消失）
DELETE {harbor}/api/v2.0/projects/middleware/repositories/ops-platform/artifacts/{digest}
```

实施要点：
- 保留有 tag 的最新 3 个 artifact，其余逐个先删 tag、再删 artifact 本体（否则界面 Tags 列出现空行残留）
- 删 tag 后紧跟删本体可能 404（Harbor 内部状态异步传播），等待几十秒后轮询重试即可全部成功
- 若 tag 被设为不可变（immutable）删除失败则报告用户处理

## 镜像记录表

| 版本 | 日期 | 变更摘要 | commit | 镜像 digest |
|------|------|----------|--------|-------------|
| 1.3 | — | —（历史版本，未在本表记录） | 7a3691d | ffa08a21（短 digest） |
| 1.13 | — | —（历史版本，未在本表记录） | — | — |
| 1.14 | — | —（历史版本，未在本表记录） | — | — |
| 1.16 | — | —（历史版本，未在本表记录） | — | — |
| 1.17 | — | —（历史版本，未在本表记录） | — | — |
| 1.18 | 2026-09-03 | 服务信息页拆分 12 个 serviceinfo/ 模块（mixin 架构）；Nacos 编辑器单滚动体 transform 同步；发布对比 LCS 死循环修复；日志目录搜索定位与深色样式统一 | 2ab724b | sha256:f6a4312e42317d278590f4c0feae06a562776ce6aa1dc8b733e9a0d51f612ce2 |
| 1.19 | 2026-09-07 | 1080p 缩放体系；Nacos/ConfigMap 入口环境级判定与 ConfigMap 编辑保存；收藏父归纳分组与拖拽排序；配置弹窗 Minimap 缩略图与自绘滚动条；新增本流程文档并新增第6步旧 tag 清理 | a4e38ba | sha256:b2524a8e93c93f7db4bfb704f6ca3b1fb6642af95b23df6a9fcc088d64297cc8 |
| 1.20 | 2026-09-07 | 撤回 1080p 缩放；服务信息页工具栏下内容框滚动与卡片布局优化；环境信息页构建状态接入全局 SSE；构建步骤状态迁移 Redis 并改造步骤 SSE 为事件驱动；修复取消推送线程 DetachedInstanceError | f5cfa05 | sha256:ab76b1b912e830c2a0912f8c4bda73ee403dc8a0077a0ce2b45130a7f8f702c5 |
| 1.21 | 2026-09-16 | 服务信息页工具栏最近构建摘要按构建结果着色（成功绿底/失败红底）；Agent 二进制打包进镜像（远程安装/更新 Agent 无需挂载宿主机目录） | 6193128 | sha256:2a897c8bb77839441b1303fa0f4c2de87ef2103f372491a115e9bc82b9cabc5a |
| 1.22 | 2026-09-24 | 新增局域网聊天室入口：平台设置可配置聊天室地址，顶部用户区显示外链按钮（登录与 /api/auth/me 响应下发地址，未配置自动隐藏） | e51a788 | sha256:6d511aa8dd6e45a748db8c315403ef93de8c2f1c3b27b95df3d76da773de3722 |
| 1.23 | 2026-10-10 | 修复调度中心磁盘使用率冻结在 Agent 启动时刻的问题（磁盘容量改为每 3s statfs 实时采样，注册/心跳上报实时已用量与使用率）；Agent 安装新增自动磁盘扩容步骤（根分区/PV/LV/文件系统逐层扩展至磁盘剩余空间） | 8fdef3a | sha256:001226c60f031eb20873915697b43b7577fccc24ddb2939ecf31be5f53cb4f0b |
| 1.24 | 2026-10-10 | Agent 工作目录复用与重置保留：安装时检测到工作目录已存在则跳过初始化直接复用，重置弹窗可勾选保留工作目录（默认保留、卸载仍删除）；磁盘扩容兼容 Rocky 10：growpart 单独安装、gdisk 降为软依赖（EL10 仅 EPEL）并回显软件包安装真实报错 | 766d23b | sha256:ef648e577a0afb494ca760049c8afa4bbec7783f3f43cd5fd023cc87f2dd65ad |
| 1.25 | 2026-10-22 | 服务日志查看重构：新增 /log-view 独立标签页（实时追踪 + 日志文件两种模式、搜索回车定位与分级配色、暂停/阅读/搜索均只积压不渲染、积压满 500 断开重连、恢复按 20 行/0.5s 平滑吐字）；运行日志弹窗 ESC 全屏先缩再关；Agent 重置工作目录默认保留（开关语义改为清除数据） | 272e866 | sha256:b29a1f644e34f9e8bc4ac7c3e06287eefe3ae1e079b144715bd2dbeb158f30f8 |
| 1.26 | 2026-10-22 | 修复新增服务端口冲突：不再按 len(services)+1 推算偏移，改为扫描 deploy_config 与本地 service YAML 已占用的 nodePort 后取首个不冲突偏移（三组端口一并避让，29 个/段用尽报明确错误），新服务端口落库；修复 /api/manage/validate/service 因 Environment 与 Project 无外键导致的 JOIN 500（改为显式 ON 条件） | 63e7ae1 | sha256:def9ec18081070e58020c57277b36acfcea1a7a47e2581b05984ecc078b9348f |
| 1.27 | 2026-10-22 | 修复新标签页打开极慢：去掉 base.html 中阻塞首屏的公网 CDN echarts（改为本地 vendor + 调度中心按需加载），静态资源启用一年强缓存（配合 ?v=mtime 主动失效）；修复 Pod 日志 SSE 线程/连接泄漏（后台线程读流 + 20s 心跳，写失败即关流，避免线程耗尽导致整站变慢与 ERR_INCOMPLETE_CHUNKED_ENCODING）；修复 tail 缺省值类型错误 | 99643e7 | sha256:e9de23e24058030aed954c7001fdb9e1a2ecc3a09082e74d7fffe9aeaf1efc35 |
| 1.28 | 2026-10-22 | 日志新标签页改为独立轻量页（8 个资源，不再启动整个后台 SPA）+ SSE 连接治理（页签切走/标签页切后台自动断开）+ SSE 多路复用（新增 /api/stream，每个标签页只占 1 条浏览器连接；首页监控/服务列表/构建状态/日志流全部走 SseHub 按 topic 分发）；顺带修复 svc 生成器在 app context 块内 yield 导致的 LookupError | ca5abf1 | sha256:baa73ad1ac1b2ca3d5cfe1f8485c3cfc030c996da438c5b7c4b23df6ce5c8d3e |
| 1.29 | 2026-10-22 | 去掉「切换页签/标签页切后台就断 SSE」：多路复用后每标签页仅 1 条连接，连接数已有保障，断连只会带来反复重连、重放历史与丢失滚动位置/暂停态；保留 SseHub 多路复用与 SchedulePage 原有逻辑 | ef407e4 | sha256:90702381aa82fdea10ee3a1194e939eca5b4af7936a61bc6afbab782142118ac |
| 1.30 | 2026-11-02 | 修复 Rocky 10 磁盘扩容失败（growpart NOCHANGE 中断安装）：扩容改为「先探测、按需扩容」——用分区表（fdisk）算分区末尾真正可扩空间，有才 growpart，没有多余空间就跳过；扩容前 rescan 磁盘 + partx -u 同步内核视图；growpart 失败三段兜底（内核重读已变大 / NOCHANGE 视为无多余空间 / 其他才失败）；收尾摘要反映实际结果 | e64def9 | sha256:ac8ca97959c3a72f787a9b86d9c07776f78bf495d3dd7e17da2ec335ae62a1d4 |
| 1.31 | 2026-11-02 | 磁盘扩容判定再修：末尾可扩空间门槛提到 2MB（此前 1MB 对齐间隙被误判为可扩空间，白跑 growpart）；区分「分区表已到盘尾但内核未同步」——根分区在用时 partx -u 会 EBUSY 静默失败、内核不允许在线调整分区大小，此时提示「重启后即可识别完整容量」并继续安装，不再误判为失败中断 | d73b5ad | sha256:8782611676162632d6f75e3af828039188471d6c4f7bd3985062e007dedeaa43 |
| 1.32 | 2026-11-04 | 新增发版完成飞书卡片通知：流程模板可开关末步「Webhook通知」（后端 7 步 / 前端 5 步，Master 执行），标题「项目 环境 发版成功/失败」（成功绿、失败红），正文分支/构建编号/执行人/镜像版本 + 发版时间与署名；Webhook 三级兜底（模板地址 → 系统设置 → 跳过），系统设置新增全局地址/签名密钥与发送测试 | 2642dd7 | sha256:f53f043d77d33da0927c89f47d12d773670ebdc8631627a731db4e6cfdde8ced |
| 1.33 | 2026-11-04 | 发版通知卡片改版：标题带 📢、正文改为 emoji 逐行样式（📋任务名称 / 🔢构建编号 / 🌿分支 / 🌟构建状态 / 🕐构建用时 / 👤执行者 / 🏷镜像版本），新增构建用时（取 duration，格式 3 min 3 sec / 45 sec / 1 h 2 min） | 49390a3 | sha256:4fb2bc05e0985df2f99d1e01d26c7025bc03de4f99c2bfc4b3df7b5bf7f92e4e |
| 1.34 | 2026-11-04 | 发版通知卡片标题改为「中文项目名 » 项目名-环境名」（如 云盛花 » ysh-dev）：前半段取 projects.description（自动导入回退 name），后半段固定 projects.name-environments.name，任务名称同步 | 716a568 | sha256:07ee089f6d1252b0aad6062220f5824bd10dd4a9c1c7cac3e2d4dfea5a7a57b8 |
| 1.35 | 2026-11-26 | 多仓 CICD 模板/批量构建/首个服务分支规则；Agent 多仓服务映射、精确 jar 与 Maven Settings；仓库 K8s 模板/APOLLO_META；中间件 NodePort 固定槽位与账号映射；环境详情展示优化 | 9486165 | sha256:6611ccb880f380a3d70a3167e4b1d2519678c5a127ee6e11c506bc3a35f9d622 |
| 1.36 | 2026-11-26 | 新增环境复制服务/中间件清单固定高度滚动，避免服务数量过多把底部操作栏顶出屏幕 | 1be78a7 | sha256:298d791f7758552f20654ac0e6c46dae44f5a2c9c2c1e7aa405a564424562575 |
| 1.37 | 2026-11-26 | 独立多仓发版页与批次查询接口；Agent 支持 --max-concurrent；m2 缓存只挂 repository、settings 按需单独挂载，修复 Docker 在宿主缓存目录生成 0 字节 settings.xml 导致后续构建 Maven FATAL | e70bc6a | sha256:4fc0958e3f2debc2dd01865f71019800fb46671b6d3dbbaa701b6c9453fd5cdd |
| 1.38 | 2026-11-26 | 移除独立多仓发版页与菜单，批次进度收敛到服务信息页（构建记录/构建中/最近构建）；修复制品发布：同会话 package + maven-deploy-plugin 3.1.1 alt 仓库新语法 | e8b9269 | sha256:4debf66056bc0a00b47a7df93b028f31b2d6c145182faa2698e62d4d3f3e3867 |
| 1.39 | 2026-11-26 | Agent 多仓产物落盘修复：Dockerfile 为 ADD/COPY pkg 时把产物放入 pkg/（修复 docker build "/pkg": not found），java8 的 ADD {{jar_name}} 保持平铺；实测 2 服务批次全链路成功 | aa7222e | sha256:7b6f3dffc6a159ebba4e8bd82ea31ca1e15152a782532888b278f1897ec4b92f |
| 1.40 | 2026-11-26 | 多仓批次按仓库展示、服务名推导仓库（同仓多服务只建一个构建）；保留策略按批次且跳过运行中目录；日志 SSE 提速（Agent 200ms 增量读+首帧只回放 200KB，Master 用 DB 状态兜底结束判定、轮询 0.2s，前端按帧渲染） | f2336d8 | sha256:e210b11b27e51d2251e9a5930365f7b29aa7273a28ea283fe7f5f04afa2de760 |
| 1.41 | 2026-11-26 | 修复多仓并发构建互相删镜像（cash-gio 推送报「镜像本地不存在」）：Agent 构建前清理改为按本次产出的服务镜像逐个保留最新 1 个；Agent 重启自愈——新进程 running_count=0 时把遗留在途构建置失败、补跳步骤、释放环境锁并重新调度 | 82ea250 | sha256:b92b28d2a9ed67c89f77d23e0d201d3974b5fab193093a76235d2f20f3053f9d |
| 1.42 | 2026-11-26 | 多仓库「仅制品」前置仓库（ruoyi-common 类库只发私仓不打镜像，批次自动带上并优先，其他仓库调度侧排队等它）；服务信息页接入 Apollo 配置（Portal 地址解析、namespace 切换与发布对比） | 30c6e7c | sha256:3d0e6147558c7eeaba6b8a2fc29186a06ff5706c73861627fb210d4e6c49a2fd |
| 1.43 | 2026-11-26 | 工作区构建（未单独入库）：服务端口以各仓库真实监听的 service_port 生成容器端口/Service/探针；Apollo Portal NodePort 解析增加容器化环境查 K8s Service 的兜底与 30s 缓存 | a13bb8f（对应提交） | sha256:d7c0ad0f070836187d757d0a3bb5e5f67969ef5de404d4ef532e94006f05029e |
| 1.44 | 2026-11-27 | Apollo 配置读取提速：会话按 Portal 地址复用、去掉每次 26KB 的 /apps 登录校验，envs/appId/namespace 列表进程级缓存；配置内容只取指定 namespace 的 items，namespace 下拉拆独立接口并行加载，切换 namespace 只发一次 items 请求（实测 2.05s → 57~283ms） | 1fe79fa | sha256:75e797288c971e86c23da6a1f989f9b7416e946eead1242e1282623df10d8c97 |
| 1.49 | 2026-12-15 | 构建日志大日志提速：`_StepLineSplitter`/`_merge_step_segments` 改 O(n)（1MB 日志 TTFB 8~9s → 约 1s）；取消通知改 `cancelled` 状态（Agent 上报 cancelled + Master 兼容旧 Agent、卡片灰色「已取消」）；含工作区 DDL 自动同步按目标库并行/忽略删除语义与部署模板更新（Harbor 已有未登记 1.46~1.48，本次顺延为 1.49） | ecb2792 | sha256:e6e4b029895bb0757434552465b39ac1e125bf92b0e6f3545e4e85a5536edcae |
| 1.50 | 2026-12-15 | 服务信息页 /api/stream 首帧提速：kubeconfig 解析按原文缓存（5min）+ 一次批量读设置；`build_service_snapshot` 的 Deployment/Service/ConfigMap/Pod 四个 K8s 列表请求并行发出并复用同一份配置，watch 复用单 ApiClient（线上 svc 快照首帧预计 1.2s → 约 0.4s） | fd71ed8 | sha256:47acda066e1f24c745ed9ebb5ae04cc33cad333571841c00f528290e22735962 |
| 1.51 | 2026-12-15 | 新增按次发版固定IP出口：`cicd_builds.fixed_ip` 默认不绑定（不跨发版记忆，重跑沿用原标识）；各发版弹窗新增开关并展示标签；自动部署按标识对本次目标 Deployment YAML 注入/移除 `nodeSelector fixed-ip=true` + `dedicated=fixed-ip:NoSchedule` toleration（标记块保格式、手动调度字段结构化合并、幂等，远程与本地同步） | 42dd9bf | sha256:02c43f0463327dc87d3a7347468111a0c28083d93a5beb15edb3ac52fc02bedd |
| 1.52 | 2026-12-16 | 日志查看升级：修复清屏误清搜索/过滤条件；新增日志工作区（`/log-view` 与服务信息页日志弹窗共用，左侧服务列表快捷切换、单屏/多服务分屏最多 4 框、田字格/列展开布局、Pod 选择；切换服务/Pod 即重连 SSE 且不保留旧积压，各窗格保留暂停积压/搜索定位/清屏/放大等原有功能）；积压追平速率调整为 50 行/0.5s | 908749e | sha256:b534654f30516e3d1cbfcf5df787b5666336107674bce48b88e3ce350bcbaa3d |
| 1.53 | 2026-12-16 | 日志页 UI 调整：顶栏统一显示项目环境与全部操作按钮（去掉服务名/Pod 展示）；内容区只保留服务名称条+日志；多窗格 SSE 改为每窗格独立 EventSource，新增/切换/关闭互不断开 | c3901fc | sha256:b78651426da92bc8221a3579005a5b7393df921767800d8aa3afc37c692b2d0a |
| 1.54 | 2026-12-16 | 日志页交互再调整：三种显示改为单服务显示/列显示/田字显示；多服务再次点击左侧已开服务关闭窗格；移除添加服务下拉与暂停按钮；服务级搜索过滤/清屏/重连移入每个窗格顶部，弹窗顶栏只保留视图切换/全屏/新标签页/关闭；默认展示上限 500 行、积压 50 行/0.2s 追平；新增左侧服务栏收起/展开功能 | ea113e2 | sha256:cefa43e06c4ad54320901dea0668a98dd3d6e90c1e9b062a2d648d3a3f1f7d44 |
| 1.55 | 2026-12-16 | 日志 SSE 合批下发：`pod_log_frames` 按最多 50 行或 50ms 合并为 `lines` 帧（历史 tail 500 行合并为一批），前端 `onmessage` 兼容 `lines`/`line` 批量入队并 RAF 合并渲染，降低事件数、JSON 解析与帧头开销 | ce84e04 | sha256:bdc99c9b0794fcf522946806f024889c8f739a03270e9d64c974b6af237625b2 |
| 1.56 | 2026-12-17 | 日志页顶部新增全局「全部清屏」按钮：一次清空所有窗格已显示日志与积压缓冲（保留各窗格搜索/过滤条件与 SSE 连接），同时保留单窗格独立「清屏」 | 9195b4c | sha256:e9f70a25051134bca404e94201e7d514837c4586a134aa07cee76504ea52e848 |
| 1.57 | 2026-12-17 | 发版弹窗固定IP出口旁展示出口 IP `121.199.65.103` 并提供一键复制（服务信息页 / 部署管理页 / CICD 多仓构建三个入口，含剪贴板兜底） | 598f01c | sha256:1149eff651a041ac55e8f1e0609283fdc1124a5a05c0e7b4403f40007fe81a06 |
| 1.58 | 2026-12-23 | 更新 Linux Agent，Git 克隆失败后最多重试 3 次，支持等待期间取消。环境管理和服务信息页构建失败弹窗可直达失败步骤日志，支持多仓批次 | 1741306 | sha256:7e656963eaf20d0374abb91be117486c8f2fe28170740b3bdb81afcf8e214981 |
| 1.59 | 2026-12-24 | 流程模板页新增测试构建：不绑环境即可验证 clone/编译/收集/打镜像/推镜像，成功后跳过部署；镜像命名空间与工作目录使用 `{project}-testbuild`，与真实环境隔离 | 0b05cfb | sha256:a50f888aa94e641bd4b69d795d9d5026fd74f568fd45b0f7a5ac7f74d1f1de75 |
| 1.60 | 2026-12-24 | 测试构建跳过镜像推送：推送依赖环境 Harbor 命名空间，无环境时只验证打包；镜像内同步更新 Linux Agent | 2503442 | sha256:eca605911cbbaaf95f5c3e78c3e3969cfa0b156478a00c5961d8ea7386fa07b0 |
| 1.61 | 2026-12-24 | 单仓流程支持 H5 发版：H5 与前端共用静态发布流水线，产物发布到环境 h5 目录；模板/构建页增加 H5 入口；构建记录编号可点进日志，分支支持一键复制 | 51e046d | sha256:6b4a093eb1a9359d2dd7130cb17191cefe8c4742c6ec579c519172f808eafc89 |
| 1.62 | 2026-12-25 | 构建弹窗支持一键发版：流程模板按类型开关且默认未启用，打开后显示已启用；只触发已启用类型，默认分支取最近一次记录，没有记录时用 master；点击一键发版先确认分支 | 455fcca | sha256:c2b26bd531189d0d9bd1ea921c76085b52307da24242c0221a9a8629209cce61 |

> 下一版本：**1.63**（build 时自动递增并回填本表）
> 历史行中 tag 已从仓库清理（仅保留最近 3 个），行本身保留作构建历史记录
