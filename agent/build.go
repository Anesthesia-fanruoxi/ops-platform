package main

// ─── 构建执行管线（动态步骤：clone → build → collect → docker_build → docker_push）───

import (
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// keepBuilds 工作目录中保留的最近构建单位数量（含当前构建），超出的旧目录自动清理；
// 多仓同批次目录算一个单位
const keepBuilds = 5

// activeBuildDirs 本节点正在执行的构建目录集合（清理旧构建时跳过）
var activeBuildDirs sync.Map

// ─── 构建任务结构 ────────────────────────────────────────────────

type BuildTask struct {
	BuildID         int        `json:"build_id"`
	BuildNo         string     `json:"build_no"`
	ProjectEnv      string     `json:"project_env"`     // "{project}-{env}-{type}" 工作子目录名
	ImageNamespace  string     `json:"image_namespace"` // "{project}-{env}" 镜像命名空间（不含 type）
	ProjectType     string     `json:"project_type"`    // "frontend" | "backend"
	Language        string     `json:"language"`
	Branch          string     `json:"branch"`
	Steps           StepConfig `json:"steps"`
	Harbor          HarborCfg  `json:"harbor"`
	CancelRequested bool       `json:"cancel_requested"`
	StartStep       int        `json:"start_step"`  // 重跑起点：默认 1 从头执行；>1 复用已有目录从该步骤续跑
	KeepBuilds      int        `json:"keep_builds"` // 构建保留数：Master 下发，用于清理旧构建目录；未设置(<1)回退默认值
}

type StepConfig struct {
	GitDockerImage    string         `json:"git_docker_image"`
	GitURL            string         `json:"git_url"`
	GitCredential     *GitCredential `json:"git_credential"`
	BuildDockerImage  string         `json:"build_docker_image"`
	BuildCommand      string         `json:"build_command"`
	MavenSettings     string         `json:"maven_settings_content"`
	ArtifactDirs      []string       `json:"artifact_dirs"`
	ArtifactDir       string         `json:"artifact_dir"` // 产物目录：各服务内统一的产物相对路径，如 target/pkg
	// 多仓库构建的服务映射（单仓不传）：服务名与产物目录解耦，避免 bootstrap 等目录同名互相覆盖
	Services          []ServiceSpec  `json:"services"`
	// 仅制品仓库：只编译并发布 jar 到私仓，本就没有可部署服务，跳过收集/镜像步骤属正常流程
	ArtifactOnly      bool           `json:"artifact_only"`
	DockerfileContent string         `json:"dockerfile_content"`
	ImageName         string         `json:"image_name"`
	ImageTag          string         `json:"image_tag"`
	BatchNo           string         `json:"batch_no"` // 多仓批次号：同批构建目录按批次整体保留
	WebDir            string         `json:"web_dir"` // 前端发布目录：Agent 机 NFS web 挂载根 + 项目/环境/web（空=跳过发布）
	SkipPush          bool           `json:"skip_push"` // 测试构建跳过推送：Harbor 命名空间依赖环境
}

// ServiceSpec 多仓库模板中的一个服务：服务名 + 仓库内产物目录
type ServiceSpec struct {
	Name    string `json:"name"`
	Dir     string `json:"dir"`
	JarName string `json:"jar_name"`
}

func normalizeServices(in []ServiceSpec) []ServiceSpec {
	out := make([]ServiceSpec, 0, len(in))
	for _, s := range in {
		name := strings.TrimSpace(s.Name)
		dir := strings.TrimSpace(s.Dir)
		if dir == "" {
			dir = "."
		}
		if name == "" {
			continue
		}
		out = append(out, ServiceSpec{Name: name, Dir: dir, JarName: strings.TrimSpace(s.JarName)})
	}
	return out
}

type GitCredential struct {
	Type     string `json:"type"`
	Username string `json:"username"`
	Secret   string `json:"secret"`
}

type HarborCfg struct {
	URL  string `json:"url"`
	User string `json:"user"`
	Pass string `json:"pass"`
}

// ─── 步骤定义 ────────────────────────────────────────────────────

type StepDef struct {
	No   int
	Key  string
	Name string
}

func normalizeArtifactDirs(dirs []string) []string {
	cleaned := make([]string, 0, len(dirs))
	for _, dir := range dirs {
		dir = strings.TrimSpace(dir)
		if dir != "" {
			cleaned = append(cleaned, dir)
		}
	}
	return cleaned
}

func getStepsDef(projectType string) []StepDef {
	if projectType == "frontend" {
		return []StepDef{
			{1, "clone", "Git Clone"},
			{2, "build", "编译构建"},
			{3, "collect", "产物收集"},
			{4, "publish", "发布到Web目录"},
		}
	}
	return []StepDef{
		{1, "clone", "Git Clone"},
		{2, "build", "编译构建"},
		{3, "collect", "产物收集"},
		{4, "docker_build", "Docker Build"},
		{5, "docker_push", "Docker Push"},
	}
}

// ─── 构建主流程 ──────────────────────────────────────────────────

func executeBuild(task *BuildTask) {
	task.Steps.ArtifactDirs = normalizeArtifactDirs(task.Steps.ArtifactDirs)
	task.Steps.Services = normalizeServices(task.Steps.Services)
	log.Printf("[Build#%d] 开始执行 type=%s branch=%s start_step=%d", task.BuildID, task.ProjectType, task.Branch, task.StartStep)

	// 统一输出"完成构建任务"（正常/失败/取消都打印），status 在结尾或提前 return 分支确定
	finalStatus := "failed"
	defer func() {
		log.Printf("[Build#%d] 完成构建任务 项目环境=%s status=%s", task.BuildID, task.ProjectEnv, finalStatus)
	}()

	// 取消控制器：登记本次构建的 runner，收到 Master 取消推送时即时终止运行中的命令
	runner := newBuildRunner(task.BuildID)
	registerRunner(runner)
	defer unregisterRunner(runner)

	// 任务下发即带取消标记（push_cancel 失败/任务在途）：不再执行，直接上报取消
	if task.CancelRequested {
		log.Printf("[Build#%d] 任务下发即带取消标记（push_cancel 失败或任务在途），直接上报取消", task.BuildID)
		sendResult(task.BuildID, "cancelled", "", "构建已取消")
		return
	}

	// 目录结构：{WorkDir}/{project}-{env}/{buildNo}/{code,product,logs}
	projEnvDir := filepath.Join(cfg.WorkDir, task.ProjectEnv)
	buildDir := filepath.Join(projEnvDir, task.BuildNo)
	codeDir := filepath.Join(buildDir, "code")
	productDir := filepath.Join(buildDir, "product")
	logDir := filepath.Join(buildDir, "logs")

	// 重跑起点：<1 视为从头执行
	startStep := task.StartStep
	if startStep < 1 {
		startStep = 1
	}

	// 登记运行中构建目录：清理旧构建时跳过，避免并发构建时删掉同节点的代码/日志
	activeBuildDirs.Store(buildDir, struct{}{})
	defer activeBuildDirs.Delete(buildDir)

	if startStep > 1 {
		// 重跑：保留已有构建目录（复用代码/产物），仅校验与补齐；目录被清理则无法续跑
		if _, err := os.Stat(codeDir); err != nil {
			sendResult(task.BuildID, "failed", "", "构建目录已被清理，无法重跑，请重新触发完整构建")
			return
		}
		os.MkdirAll(productDir, 0755)
		os.MkdirAll(logDir, 0755)
	} else {
		os.RemoveAll(buildDir)
		os.MkdirAll(codeDir, 0755)
		os.MkdirAll(productDir, 0755)
		os.MkdirAll(logDir, 0755)
	}
	// 批次标记：同批构建目录在清理时整体保留/淘汰（单仓构建无标记，各自为一个单位）
	if bn := strings.TrimSpace(task.Steps.BatchNo); bn != "" {
		if err := os.WriteFile(filepath.Join(buildDir, ".batch_no"), []byte(bn), 0644); err != nil {
			log.Printf("[Build#%d] 写入批次标记失败(不影响构建): %v", task.BuildID, err)
		}
	}

	steps := getStepsDef(task.ProjectType)
	success := true
	errMsg := ""
	digest := ""
	var cancelled bool
	var images []string

	// 单文件日志：所有步骤写入 logs/build.log，以 === 标签分隔（重跑时追加于历史之后）
	stepLog := newStepLogger(logDir)
	defer stepLog.close()

	// 若因取消被终止，上报并结束构建（各步骤错误分支优先检查）
	abortIfCancelled := func(stepNo int, stepKey string) bool {
		if !runner.isKilled() {
			return false
		}
		stepLog.log("[CANCELLED] 构建已取消")
		sendStep(task.BuildID, stepNo, stepKey, "failed", "构建已取消")
		sendResult(task.BuildID, "cancelled", "", "构建已取消")
		return true
	}

	// Step 1: Git Clone（Docker 容器化）
	if startStep <= 1 {
		cancelled = sendStep(task.BuildID, 1, "clone", "running", "")
		if cancelled {
			sendResult(task.BuildID, "cancelled", "", "构建已取消")
			return
		}
		stepLog.log(fmt.Sprintf("=== Git Clone ===\n分支: %s\nURL: %s\nDocker镜像: %s\n", task.Branch, task.Steps.GitURL, task.Steps.GitDockerImage))
		if err := execGitClone(runner, stepLog, task, codeDir); err != nil {
			if abortIfCancelled(1, "clone") {
				return
			}
			success = false
			errMsg = "git clone 失败: " + err.Error()
			stepLog.log("[ERROR] " + errMsg)
			sendStep(task.BuildID, 1, "clone", "failed", errMsg)
		} else {
			sendStep(task.BuildID, 1, "clone", "success", "")
		}
	}

	// Step 2: 编译构建（Docker 容器化）
	if startStep <= 2 {
		if success && task.Steps.BuildCommand != "" {
			cancelled = sendStep(task.BuildID, 2, "build", "running", "")
			if cancelled {
				sendResult(task.BuildID, "cancelled", "", "构建已取消")
				return
			}
			stepLog.log(fmt.Sprintf("\n=== 编译构建 ===\nDocker镜像: %s\n命令: %s\n", task.Steps.BuildDockerImage, task.Steps.BuildCommand))
			if err := execBuild(runner, stepLog, task, codeDir); err != nil {
				if abortIfCancelled(2, "build") {
					return
				}
				success = false
				errMsg = "编译构建失败: " + err.Error()
				stepLog.log("[ERROR] " + errMsg)
				sendStep(task.BuildID, 2, "build", "failed", errMsg)
			} else {
				sendStep(task.BuildID, 2, "build", "success", "")
			}
		} else if success {
			sendStep(task.BuildID, 2, "build", "success", "")
		}
	}

	// Step 3: 产物收集
	if startStep <= 3 && success {
		// 后端未配置服务目录：跳过产物收集/打镜像/推送，构建报 success，
		// 由 Master 在部署步骤置 waiting，等平台勾选回填模板后重新构建
		if task.ProjectType == "backend" && len(task.Steps.ArtifactDirs) == 0 {
			reason := "未配置服务目录：跳过产物收集 / Docker Build / Docker Push，请到平台部署步骤配置服务目录后重新构建"
			if task.Steps.ArtifactOnly {
				reason = "仅制品仓库：产物已发布到私仓，跳过产物收集 / Docker Build / Docker Push"
			}
			stepLog.log("\n=== 产物收集 ===\n" + reason)
			sendStep(task.BuildID, 3, "collect", "skipped", "")
			sendStep(task.BuildID, 4, "docker_build", "skipped", "")
			sendStep(task.BuildID, 5, "docker_push", "skipped", "")
			finalStatus = "success"
			sendResult(task.BuildID, "success", "", "")
			return
		}
		cancelled = sendStep(task.BuildID, 3, "collect", "running", "")
		if cancelled {
			sendResult(task.BuildID, "cancelled", "", "构建已取消")
			return
		}
		stepLog.log(fmt.Sprintf("\n=== 产物收集 ===\n服务目录: %s\n产物目录: %s\n", strings.Join(task.Steps.ArtifactDirs, ", "), task.Steps.ArtifactDir))
		if err := execCollectArtifacts(stepLog, task, codeDir, productDir); err != nil {
			if abortIfCancelled(3, "collect") {
				return
			}
			success = false
			errMsg = "产物收集失败: " + err.Error()
			stepLog.log("[ERROR] " + errMsg)
			sendStep(task.BuildID, 3, "collect", "failed", errMsg)
		} else {
			sendStep(task.BuildID, 3, "collect", "success", "")
		}
	}

	// Step 4: 发布到 Web 目录（仅前端，产物 dist 拷贝到 Agent 机 NFS 挂载的 web 目录）
	if success && task.ProjectType == "frontend" {
		if startStep <= 4 {
			cancelled = sendStep(task.BuildID, 4, "publish", "running", "")
			if cancelled {
				sendResult(task.BuildID, "cancelled", "", "构建已取消")
				return
			}
			webDir := task.Steps.WebDir
			if webDir == "" {
				stepLog.log("未配置前端发布目录（web_dir 为空），跳过发布")
				sendStep(task.BuildID, 4, "publish", "skipped", "")
			} else {
				stepLog.log(fmt.Sprintf("\n=== 发布到 Web 目录 ===\n源: %s/dist\n目标: %s\n", productDir, webDir))
				if err := execPublishDist(stepLog, productDir, webDir); err != nil {
					if abortIfCancelled(4, "publish") {
						return
					}
					success = false
					errMsg = "发布失败: " + err.Error()
					stepLog.log("[ERROR] " + errMsg)
					sendStep(task.BuildID, 4, "publish", "failed", errMsg)
				} else {
					sendStep(task.BuildID, 4, "publish", "success", "")
				}
			}
		}
	}

	// Step 4 & 5: Docker Build + Push（仅后端）
	if success && task.ProjectType == "backend" {
		// 构建前清理本次涉及服务的旧镜像（非致命，每服务保留最新一个）
		if startStep <= 4 {
			execCleanupImages(runner, stepLog, task, productDir)
		}
		// Step 4: Docker Build（多线程）
		if startStep <= 4 {
			cancelled = sendStep(task.BuildID, 4, "docker_build", "running", "")
			if cancelled {
				sendResult(task.BuildID, "cancelled", "", "构建已取消")
				return
			}
			stepLog.log(fmt.Sprintf("\n=== Docker Build ===\n命名空间: %s/%s\nTag: %s\n", task.Harbor.URL, task.ImageNamespace, task.Steps.ImageTag))
			var err error
			images, err = execDockerBuild(runner, stepLog, task, productDir)
			if err != nil {
				if abortIfCancelled(4, "docker_build") {
					return
				}
				success = false
				errMsg = "docker build 失败: " + err.Error()
				stepLog.log("[ERROR] " + errMsg)
				sendStep(task.BuildID, 4, "docker_build", "failed", errMsg)
			} else {
				sendStep(task.BuildID, 4, "docker_build", "success", "")
			}
		} else {
			// 从 Step5 重跑：跳过构建，从产物目录重建镜像列表（上次构建的镜像仍在本地 docker）
			images = listBuiltImages(task, productDir)
			log.Printf("[Build#%d] 重跑跳过 Docker Build，复用已有镜像 %d 个", task.BuildID, len(images))
			if len(images) == 0 {
				success = false
				errMsg = "未找到可推送的镜像（产物目录可能已被清理），请从 Docker Build 重跑"
				sendStep(task.BuildID, 5, "docker_push", "failed", errMsg)
			}
		}

		// Step 5: Docker Push（测试构建跳过：推送目标命名空间依赖环境）
		if success && startStep <= 5 {
			if task.Steps.SkipPush {
				stepLog.log("\n=== Docker Push ===\n测试构建跳过推送：镜像仓库命名空间依赖环境")
				sendStep(task.BuildID, 5, "docker_push", "skipped", "")
			} else if task.Harbor.URL != "" {
				cancelled = sendStep(task.BuildID, 5, "docker_push", "running", "")
				if cancelled {
					sendResult(task.BuildID, "cancelled", "", "构建已取消")
					return
				}
				stepLog.log(fmt.Sprintf("\n=== Docker Push ===\nRegistry: %s\n镜像数: %d\n", task.Harbor.URL, len(images)))
				if err := execDockerPush(runner, stepLog, task, images); err != nil {
					if abortIfCancelled(5, "docker_push") {
						return
					}
					success = false
					errMsg = "docker push 失败: " + err.Error()
					stepLog.log("[ERROR] " + errMsg)
					sendStep(task.BuildID, 5, "docker_push", "failed", errMsg)
				} else {
					if len(images) > 0 {
						digest = getImageDigest(images[0])
					}
					sendStep(task.BuildID, 5, "docker_push", "success", "")
				}
			} else {
				sendStep(task.BuildID, 5, "docker_push", "success", "")
			}
		}
	}

	// 回调最终结果
	status := "success"
	if !success {
		status = "failed"
	}
	finalStatus = status
	sendResult(task.BuildID, status, digest, errMsg)

	// 保留最近构建目录（含本次），便于在工作目录查阅代码与产物；保留数跟随 Master 下发，未设置回退默认值
	keep := task.KeepBuilds
	if keep < 1 {
		keep = keepBuilds
	}
	cleanupOldBuilds(projEnvDir, keep)
	_ = steps
}

// listBuiltImages 按镜像命名规范从产物目录重建镜像列表（用于从 Docker Push 重跑时复用已构建镜像）
func listBuiltImages(task *BuildTask, productDir string) []string {
	entries, err := os.ReadDir(productDir)
	if err != nil {
		return nil
	}
	var images []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		images = append(images, fmt.Sprintf("%s/%s:%s", task.Harbor.URL, task.ImageNamespace+"/"+e.Name(), task.Steps.ImageTag))
	}
	return images
}

// cleanupOldBuilds 按"构建单位"保留最近 keep 个：同批次（.batch_no 相同）目录算一个单位，
// 单仓构建各自为单位；单位时间取目录最新 mtime。运行中的构建目录不删。
func cleanupOldBuilds(projEnvDir string, keep int) {
	entries, err := os.ReadDir(projEnvDir)
	if err != nil {
		return
	}
	type buildEntry struct {
		name    string
		modTime time.Time
		unit    string
	}
	var dirs []buildEntry
	unitTime := map[string]time.Time{}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		info, infoErr := e.Info()
		if infoErr != nil {
			continue
		}
		unit := "build:" + e.Name()
		if data, rerr := os.ReadFile(filepath.Join(projEnvDir, e.Name(), ".batch_no")); rerr == nil {
			if bn := strings.TrimSpace(string(data)); bn != "" {
				unit = "batch:" + bn
			}
		}
		dirs = append(dirs, buildEntry{name: e.Name(), modTime: info.ModTime(), unit: unit})
		if t, ok := unitTime[unit]; !ok || info.ModTime().After(t) {
			unitTime[unit] = info.ModTime()
		}
	}
	var units []string
	for u := range unitTime {
		units = append(units, u)
	}
	sort.Slice(units, func(i, j int) bool { return unitTime[units[i]].After(unitTime[units[j]]) })
	log.Printf("[Cleanup] 目录=%s 当前构建数=%d 单位数=%d 保留单位=%d", projEnvDir, len(dirs), len(units), keep)
	drop := map[string]bool{}
	for i := keep; i < len(units); i++ {
		drop[units[i]] = true
	}
	for _, d := range dirs {
		if !drop[d.unit] {
			continue
		}
		full := filepath.Join(projEnvDir, d.name)
		if _, running := activeBuildDirs.Load(full); running {
			log.Printf("[Cleanup] 跳过运行中构建目录: %s", d.name)
			continue
		}
		os.RemoveAll(full)
		log.Printf("[Cleanup] 已清理旧构建目录: %s (mtime=%s, unit=%s)", d.name, d.modTime.Format("2006-01-02 15:04:05"), d.unit)
	}
}

// ─── 任务内容摘要（脱敏）─────────────────────────────────────────

// logTaskSummary 输出接收到的完整任务配置（凭据脱敏），便于核对 Master 下发的任务体
func logTaskSummary(task *BuildTask) {
	credType := "none"
	if task.Steps.GitCredential != nil {
		credType = task.Steps.GitCredential.Type
	}
	log.Printf("[Build#%d] ── 接收任务配置 ──", task.BuildID)
	log.Printf("[Build#%d]   项目类型=%s 语言=%s 分支=%s", task.BuildID, task.ProjectType, task.Language, task.Branch)
	log.Printf("[Build#%d]   git镜像=%s 仓库=%s 凭据=%s", task.BuildID, task.Steps.GitDockerImage, maskGitURL(task.Steps.GitURL), credType)
	log.Printf("[Build#%d]   构建镜像=%s 构建命令=%q", task.BuildID, task.Steps.BuildDockerImage, task.Steps.BuildCommand)
	log.Printf("[Build#%d]   服务目录=%v 产物目录=%s Dockerfile=%dB 镜像空间=%s/%s Tag=%s", task.BuildID, task.Steps.ArtifactDirs, task.Steps.ArtifactDir, len(task.Steps.DockerfileContent), task.Harbor.URL, task.ImageNamespace, task.Steps.ImageTag)
	log.Printf("[Build#%d]   Harbor=%s 用户=%s", task.BuildID, task.Harbor.URL, task.Harbor.User)
}

// ─── Step 1: Git Clone（Docker 容器化）────────────────────────────

func cloneWithRetry(runner *buildRunner, logger *stepLogger, codeDir string, delay time.Duration, clone func() error) error {
	const maxRetries = 3
	for attempt := 0; ; attempt++ {
		if runner.isKilled() {
			return errBuildCancelled
		}
		err := clone()
		if runner.isKilled() {
			return errBuildCancelled
		}
		if err == nil || attempt == maxRetries {
			return err
		}
		logger.log(fmt.Sprintf("[WARN] git clone 失败: %v，%s 后进行第 %d/%d 次重试", err, delay, attempt+1, maxRetries))
		select {
		case <-runner.done:
			return errBuildCancelled
		case <-time.After(delay):
		}
		delay *= 2
		// 仅清理本次 clone 的工作目录，避免残留 .git 等文件阻止下一次克隆。
		if err := os.RemoveAll(codeDir); err != nil {
			return fmt.Errorf("清理代码目录失败: %w", err)
		}
		if err := os.MkdirAll(codeDir, 0755); err != nil {
			return fmt.Errorf("重建代码目录失败: %w", err)
		}
	}
}

func execGitClone(runner *buildRunner, logger *stepLogger, task *BuildTask, codeDir string) error {
	cloneURL := buildCloneURL(task)
	gitImage := task.Steps.GitDockerImage
	if gitImage == "" {
		gitImage = "alpine/git:latest"
	}

	// 构建 docker run 参数：--entrypoint git 保证无论镜像默认入口是什么都能正确执行 git
	args := []string{
		"run", "--rm",
		"--entrypoint", "git",
		"-v", codeDir + ":/workspace",
		"-e", "GIT_TERMINAL_PROMPT=0",
		"-e", "GIT_SSL_NO_VERIFY=true",
	}

	// SSH 凭据：私钥写入独立临时目录（不放 buildDir，避免 clone 目标目录非空导致失败），挂载进容器
	if task.Steps.GitCredential != nil && task.Steps.GitCredential.Type == "ssh_key" {
		keyPath, cleanupKey := writeDeployKey(task)
		defer cleanupKey()
		if keyPath != "" {
			args = append(args, "-v", keyPath+":/tmp/deploy_key:ro")
			args = append(args, "-e", "GIT_SSH_COMMAND=ssh -i /tmp/deploy_key -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null")
			logger.log("  凭据类型: ssh_key（已生成临时私钥并挂载）")
		} else {
			logger.log("  [WARN] ssh_key 凭据写入临时文件失败，将以无凭据方式尝试")
		}
	} else if task.Steps.GitCredential != nil {
		logger.log(fmt.Sprintf("  凭据类型: %s", task.Steps.GitCredential.Type))
	}

	args = append(args, gitImage)
	args = append(args, "clone", "--depth", "1", "-b", task.Branch, cloneURL, "/workspace")

	// 日志脱敏：不输出内嵌凭据的 cloneURL
	logger.log(fmt.Sprintf("  镜像: %s", gitImage))
	logger.log(fmt.Sprintf("  拉取: %s (分支: %s)", maskGitURL(cloneURL), task.Branch))
	if err := cloneWithRetry(runner, logger, codeDir, 2*time.Second, func() error {
		return runner.runCmd(logger, codeDir, "docker", args...)
	}); err != nil {
		return err
	}

	// clone 成功后输出最近提交信息（hash/作者/日期/提交信息），best-effort 不影响构建
	logger.log("\n  --- 最近提交 ---")
	logArgs := []string{
		"run", "--rm",
		"--entrypoint", "git",
		"-v", codeDir + ":/workspace",
		"-w", "/workspace",
		gitImage,
		"log", "-1",
		"--date=format:%Y-%m-%d %H:%M:%S",
		"--pretty=format:  提交: %h%n  作者: %an <%ae>%n  日期: %ad%n  信息: %s",
	}
	if err := runner.runCmd(logger, codeDir, "docker", logArgs...); err != nil {
		logger.log("  [WARN] 读取提交信息失败: " + err.Error())
	}
	return nil
}

// ─── Step 2: 编译构建（Docker 容器化）────────────────────────────

func execBuild(runner *buildRunner, logger *stepLogger, task *BuildTask, codeDir string) error {
	buildImage := task.Steps.BuildDockerImage
	if buildImage == "" {
		// 无镜像则直接在宿主机执行（兼容）
		if strings.TrimSpace(task.Steps.MavenSettings) != "" {
			logger.log("  [WARN] 已选择 Maven Settings，但未配置编译镜像，宿主机构建不会自动加载")
		}
		parts := strings.Fields(task.Steps.BuildCommand)
		if len(parts) == 0 {
			return nil
		}
		return runner.runCmd(logger, codeDir, parts[0], parts[1:]...)
	}

	// m2 仓库缓存持久化：{WorkDir}/.m2/repository 挂载到容器 /root/.m2/repository，
	// 避免每次编译重新下载依赖（跨项目/环境共享，构建目录清理不影响缓存）。
	// 不能把整个 {WorkDir}/.m2 挂到 /root/.m2：settings.xml 的挂载目标位于 /root/.m2 内，
	// Docker 会在被绑定的宿主目录里创建 0 字节占位文件，导致之后未选 Maven Settings 的构建
	// 读到空 /root/.m2/settings.xml 直接失败；改为按需单独挂 settings 文件
	m2HomeDir := filepath.Join(cfg.WorkDir, ".m2")
	m2RepoDir := filepath.Join(m2HomeDir, "repository")
	if err := os.MkdirAll(m2RepoDir, 0755); err != nil {
		logger.log(fmt.Sprintf("  [WARN] 创建m2缓存目录失败(不影响构建): %v", err))
	}
	agentSettings := filepath.Join(m2HomeDir, "settings.xml")

	args := []string{
		"run", "--rm",
		"-v", codeDir + ":/workspace",
		"-v", m2RepoDir + ":/root/.m2/repository",
	}
	// settings 挂载：任务下发的优先；未指定时回退 Agent 默认 settings（{WorkDir}/.m2/settings.xml）
	settingsPath := ""
	settingsLabel := ""
	if content := strings.TrimSpace(task.Steps.MavenSettings); content != "" {
		// 每次构建写独立 settings.xml（工作目录下 0700 临时目录），构建结束即删
		settingsRoot := filepath.Join(cfg.WorkDir, ".maven-settings")
		if err := os.MkdirAll(settingsRoot, 0700); err != nil {
			return fmt.Errorf("创建 Maven settings 目录失败: %v", err)
		}
		settingsDir, err := os.MkdirTemp(settingsRoot, "build-")
		if err != nil {
			return fmt.Errorf("创建 Maven settings 临时目录失败: %v", err)
		}
		path := filepath.Join(settingsDir, "settings.xml")
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			os.RemoveAll(settingsDir)
			return fmt.Errorf("写入 Maven settings 失败: %v", err)
		}
		defer os.RemoveAll(settingsDir)
		settingsPath = path
		settingsLabel = "任务下发"
	} else if fi, err := os.Stat(agentSettings); err == nil && fi.Mode().IsRegular() && fi.Size() > 0 {
		settingsPath = agentSettings
		settingsLabel = "Agent 默认"
	}
	if settingsPath != "" {
		args = append(args, "-v", settingsPath+":/root/.m2/settings.xml:ro")
		logger.log(fmt.Sprintf("  使用 Maven Settings（%s）: /root/.m2/settings.xml", settingsLabel))
	}
	args = append(args,
		"-w", "/workspace",
		buildImage,
		"sh", "-c", task.Steps.BuildCommand,
	)

	logger.log(fmt.Sprintf("  执行: docker %s", strings.Join(args, " ")))
	return runner.runCmd(logger, codeDir, "docker", args...)
}

// ─── Step 3: 产物收集 ─────────────────────────────────────────────

func execCollectArtifacts(logger *stepLogger, task *BuildTask, codeDir, productDir string) error {
	absCode, _ := filepath.Abs(codeDir)
	absProduct, _ := filepath.Abs(productDir)
	logger.log(fmt.Sprintf("  代码目录: %s", absCode))
	logger.log(fmt.Sprintf("  产物根目录: %s", absProduct))

	// 前端：固定收集 dist 目录
	if task.ProjectType == "frontend" {
		if err := collectOne(logger, codeDir, productDir, "dist", ""); err != nil {
			return err
		}
		logger.log("  产物收集完成，共 1 个目录")
		return nil
	}

	// 多仓库：按服务名落盘（服务名 ≠ 目录名），排除仓库内目录名重复的问题。
	// 产物包由服务级 jar_name 精确指定；未配置时按 Maven 默认 target/*.jar 兜底。
	if len(task.Steps.Services) > 0 {
		artifactSub := task.Steps.ArtifactDir
		if artifactSub == "" {
			artifactSub = "target/*.jar"
		}
		for _, svc := range task.Steps.Services {
			if err := collectOneAs(logger, codeDir, productDir, svc.Dir, svc.Name, svc.JarName, artifactSub); err != nil {
				return err
			}
		}
		// Dockerfile 用 ADD/COPY pkg .（平台 jre/java17 模板）时，产物需放进 pkg/ 子目录，
		// 否则 docker build 报 "/pkg": not found；java8 模板 ADD {{jar_name}} 则保持平铺
		if dockerfileUsesPkg(task.Steps.DockerfileContent) {
			for _, svc := range task.Steps.Services {
				if err := stageIntoPkgDir(logger, productDir, svc.Name); err != nil {
					return err
				}
			}
		}
		logger.log(fmt.Sprintf("  产物收集完成，共 %d 个服务（多仓库）", len(task.Steps.Services)))
		return nil
	}

	// 后端：服务目录列表 + 各服务统一的产物子目录
	svcDirs := normalizeArtifactDirs(task.Steps.ArtifactDirs)
	if len(svcDirs) == 0 {
		return fmt.Errorf("未配置服务目录")
	}
	artifactSub := strings.TrimSpace(task.Steps.ArtifactDir)
	for _, svc := range svcDirs {
		if err := collectOne(logger, codeDir, productDir, svc, artifactSub); err != nil {
			return err
		}
	}
	logger.log(fmt.Sprintf("  产物收集完成，共 %d 个服务", len(svcDirs)))
	return nil
}

// dockerfileUsesPkg 判断 Dockerfile 是否要求产物位于 pkg/ 子目录（平台 jre/java17 模板为 ADD pkg .）
func dockerfileUsesPkg(content string) bool {
	lower := strings.ToLower(content)
	for _, kw := range []string{"add pkg", "copy pkg", "add ./pkg", "copy ./pkg"} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

// stageIntoPkgDir 把服务产物目录下的平铺文件移入 pkg/ 子目录，供 ADD pkg . 类 Dockerfile 使用
func stageIntoPkgDir(logger *stepLogger, productDir, svcName string) error {
	stageDir := filepath.Join(productDir, svcName)
	entries, err := os.ReadDir(stageDir)
	if err != nil {
		return nil
	}
	pending := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.Name() != "pkg" {
			pending = append(pending, e.Name())
		}
	}
	if len(pending) == 0 {
		return nil
	}
	pkgDir := filepath.Join(stageDir, "pkg")
	if err := os.MkdirAll(pkgDir, 0755); err != nil {
		return fmt.Errorf("创建 pkg 目录失败: %v", err)
	}
	for _, name := range pending {
		if err := os.Rename(filepath.Join(stageDir, name), filepath.Join(pkgDir, name)); err != nil {
			return fmt.Errorf("产物移入 pkg 目录失败: %v", err)
		}
	}
	logger.log(fmt.Sprintf("  %s: 产物按 Dockerfile 约定放入 pkg/", svcName))
	return nil
}

// splitArtifactCandidates 解析产物目录候选链（| 分隔，逐段去空白），全部为空时返回 nil
func splitArtifactCandidates(s string) []string {
	var out []string
	for _, part := range strings.Split(s, "|") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// containsGlob 判断候选是否含通配符（Go 的 * 不跨目录分隔符，? 匹配单个字符）
func containsGlob(p string) bool {
	return strings.ContainsAny(p, "*?")
}

// globStaticDir 返回 glob 候选中首个通配符（* 或 ?）之前的目录（绝对路径），
// 作为匹配结果落盘相对路径的基准；通配符位于第一段（如 *.jar）时返回空串。
func globStaticDir(svcAbs, cand string) string {
	idx := strings.IndexAny(cand, "*?")
	if idx < 0 {
		return ""
	}
	if slash := strings.LastIndex(cand[:idx], "/"); slash > 0 {
		return filepath.Join(svcAbs, filepath.FromSlash(cand[:slash]))
	}
	return ""
}

// collectOne 收集单个服务的产物到 product 下（均按 basename 扁平化）：
//
//	artifactSub 支持 | 分隔的候选链（如 target/pkg | target/*.jar），按序探测首个命中者：
//	  - 无通配符候选：路径存在即整目录收集 → product/{svc}/{basename}（旧语义，单文件亦可）
//	  - 含通配符候选（* 或 ?）：glob 匹配收集，文件平铺、目录整拷，保留相对静态前缀的相对路径
//	artifactSub 为空：兼容旧配置，整个服务目录复制 → product/{svc}
func collectOne(logger *stepLogger, codeDir, productDir, svcDir, artifactSub string) error {
	return collectOneAs(logger, codeDir, productDir, svcDir, "", "", artifactSub)
}

// collectOneAs 收集单个服务到 product/{name}。
// name 为空时沿用目录 basename（单仓旧语义）；dir="." 表示产物在仓库根目录。
// jarName 非空时只收集这个精确的产物包（多仓库模板的服务配置）。
func collectOneAs(logger *stepLogger, codeDir, productDir, svcDir, name, jarName, artifactSub string) error {
	cleanSvc := filepath.Clean(svcDir)
	if filepath.IsAbs(cleanSvc) || cleanSvc == ".." || strings.HasPrefix(cleanSvc, ".."+string(os.PathSeparator)) ||
		strings.HasPrefix(cleanSvc, "../") || strings.HasPrefix(cleanSvc, `..\`) {
		return fmt.Errorf("服务目录不合法(禁止绝对路径或..): %s", svcDir)
	}

	// 二次验证：解析后的服务路径必须在 codeDir 内（dir="." 时等于 codeDir）
	svcAbs, _ := filepath.Abs(filepath.Join(codeDir, cleanSvc))
	absBase, _ := filepath.Abs(codeDir)
	if svcAbs != absBase && !strings.HasPrefix(svcAbs, absBase+string(os.PathSeparator)) {
		return fmt.Errorf("产物路径逃逸代码目录: %s", cleanSvc)
	}
	svcName := strings.TrimSpace(name)
	if svcName == "" && cleanSvc != "." {
		svcName = filepath.Base(cleanSvc)
	}
	if svcName == "" || svcName == "." || svcName == ".." || strings.ContainsAny(svcName, `/\`) {
		return fmt.Errorf("服务名不合法或为空: %q (目录: %s)", name, svcDir)
	}
	jarName = strings.TrimSpace(jarName)
	if jarName != "" && (jarName == "." || jarName == ".." || strings.ContainsAny(jarName, `/\`)) {
		return fmt.Errorf("产物包名不合法: %q (目录: %s)", jarName, svcDir)
	}
	dstBase := filepath.Join(productDir, svcName)

	candidates := splitArtifactCandidates(artifactSub)
	if len(candidates) == 0 {
		// 兼容旧配置：未配产物目录，整个服务目录复制
		if _, err := os.Stat(svcAbs); os.IsNotExist(err) {
			return fmt.Errorf("服务目录不存在: %s (完整路径: %s)", cleanSvc, svcAbs)
		}
		logger.log(fmt.Sprintf("  收集: %s → product/%s (整服务目录)", cleanSvc, svcName))
		if err := copyDir(svcAbs, dstBase); err != nil {
			return fmt.Errorf("复制产物失败 %s: %v", cleanSvc, err)
		}
		return nil
	}

	var tried []string
	for _, cand := range candidates {
		cleanSub := filepath.Clean(cand)
		if filepath.IsAbs(cleanSub) || strings.HasPrefix(cleanSub, "..") {
			return fmt.Errorf("产物目录不合法(禁止绝对路径或..): %s", cand)
		}
		if containsGlob(cand) {
			n, err := collectGlob(logger, codeDir, cleanSvc, svcAbs, dstBase, cleanSub, jarName)
			if err != nil {
				return err
			}
			if n > 0 {
				return nil
			}
			tried = append(tried, cand+"(无匹配)")
			continue
		}

		src := filepath.Join(svcAbs, cleanSub)
		absSrc, _ := filepath.Abs(src)
		if !strings.HasPrefix(absSrc, absBase+string(os.PathSeparator)) {
			return fmt.Errorf("产物路径逃逸代码目录: %s/%s", cleanSvc, cleanSub)
		}
		if _, err := os.Stat(src); err != nil {
			tried = append(tried, cand+"(不存在)")
			continue
		}
		if jarName != "" {
			// 精确产物包：候选是目录时在目录下找指定包；候选是文件时文件名必须匹配
			fi, err := os.Stat(src)
			if err != nil {
				tried = append(tried, cand+"(不存在)")
				continue
			}
			if fi.IsDir() {
				src = filepath.Join(src, jarName)
			} else if filepath.Base(src) != jarName {
				tried = append(tried, cand+"(非指定包)")
				continue
			}
			absJar, _ := filepath.Abs(src)
			if !strings.HasPrefix(absJar, absBase+string(os.PathSeparator)) {
				return fmt.Errorf("产物路径逃逸代码目录: %s/%s/%s", cleanSvc, cleanSub, jarName)
			}
			if _, err := os.Stat(src); err != nil {
				tried = append(tried, cand+"/"+jarName+"(不存在)")
				continue
			}
			logger.log(fmt.Sprintf("  收集: %s/%s/%s → product/%s/%s", cleanSvc, cleanSub, jarName, svcName, jarName))
			if err := os.MkdirAll(dstBase, 0755); err != nil {
				return fmt.Errorf("创建产物目录失败: %v", err)
			}
			if err := copyFile(src, filepath.Join(dstBase, jarName)); err != nil {
				return fmt.Errorf("复制产物失败 %s/%s/%s: %v", cleanSvc, cleanSub, jarName, err)
			}
			return nil
		}
		logger.log(fmt.Sprintf("  收集: %s/%s → product/%s/%s", cleanSvc, cleanSub, svcName, filepath.Base(cleanSub)))
		if err := os.MkdirAll(dstBase, 0755); err != nil {
			return fmt.Errorf("创建产物目录失败: %v", err)
		}
		if err := copyDir(src, filepath.Join(dstBase, filepath.Base(cleanSub))); err != nil {
			return fmt.Errorf("复制产物失败 %s/%s: %v", cleanSvc, cleanSub, err)
		}
		return nil
	}
	if jarName != "" {
		return fmt.Errorf("所有产物候选均未命中: %s（指定包: %s，已尝试: %s）", cleanSvc, jarName, strings.Join(tried, ", "))
	}
	return fmt.Errorf("所有产物候选均未命中: %s（已尝试: %s）", cleanSvc, strings.Join(tried, ", "))
}

// collectGlob 按 glob 候选收集产物：匹配 svcAbs/cand 下的文件/目录，落到 dstBase 下并保留
// 相对静态前缀目录的相对路径（如 target/*.jar 匹配 target/x.jar → product/{svc}/x.jar）。
// 返回收集条数（0 = 未命中，由调用方继续尝试下一候选）；非法模式亦视为未命中，由候选链统一报错。
func collectGlob(logger *stepLogger, codeDir, cleanSvc, svcAbs, dstBase, cand, jarName string) (int, error) {
	// 静态前缀（通配符之前的目录）仍须位于代码目录内，防止 glob 路径逃逸
	prefix := globStaticDir(svcAbs, cand)
	if prefix != "" {
		absPrefix, _ := filepath.Abs(prefix)
		absBase, _ := filepath.Abs(codeDir)
		if !strings.HasPrefix(absPrefix, absBase+string(os.PathSeparator)) {
			return 0, fmt.Errorf("产物路径逃逸代码目录: %s/%s", cleanSvc, cand)
		}
	}

	matches, err := filepath.Glob(filepath.Join(svcAbs, filepath.FromSlash(cand)))
	if err != nil {
		return 0, nil
	}

	svcName := filepath.Base(cleanSvc)
	n := 0
	for _, m := range matches {
		fi, err := os.Stat(m)
		if err != nil {
			continue
		}
		if jarName != "" && (fi.IsDir() || filepath.Base(m) != jarName) {
			continue
		}
		rel := filepath.Base(m)
		if prefix != "" {
			if r, err := filepath.Rel(prefix, m); err == nil {
				rel = r
			}
		}
		logger.log(fmt.Sprintf("  收集: %s/%s → product/%s/%s", cleanSvc, cand, svcName, filepath.ToSlash(rel)))
		dst := filepath.Join(dstBase, rel)
		if fi.IsDir() {
			if err := copyDir(m, dst); err != nil {
				return n, fmt.Errorf("复制产物失败 %s/%s: %v", cleanSvc, cand, err)
			}
		} else {
			if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
				return n, fmt.Errorf("创建产物目录失败: %v", err)
			}
			if err := copyFile(m, dst); err != nil {
				return n, fmt.Errorf("复制产物失败 %s/%s: %v", cleanSvc, cand, err)
			}
		}
		n++
	}
	return n, nil
}

// ─── Step 4: Docker Build（多线程）────────────────────────────────

func execDockerBuild(runner *buildRunner, logger *stepLogger, task *BuildTask, productDir string) ([]string, error) {
	entries, err := os.ReadDir(productDir)
	if err != nil {
		return nil, fmt.Errorf("读取产物目录失败: %v", err)
	}

	var images []string
	var mu sync.Mutex
	var wg sync.WaitGroup
	var buildErr error

	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		svcName := entry.Name()
		svcPath := filepath.Join(productDir, svcName)
		// 镜像名规范：{harbor}/{namespace}/{svcName}:{tag}（命名空间取 ImageNamespace={project}-{env}，不含 type）
		fullImage := fmt.Sprintf("%s/%s:%s", task.Harbor.URL, task.ImageNamespace+"/"+svcName, task.Steps.ImageTag)

		wg.Add(1)
		go func(svc, path, img string) {
			defer wg.Done()
			logger.log(fmt.Sprintf("  [并发] 构建镜像: %s", img))

			// 写入 Dockerfile（模板保留 {{jar_name}} / {{jar_path}} / {{workdir}} 占位符，逐服务识别后替换）
			dfPath := filepath.Join(path, "Dockerfile")
			if task.Steps.DockerfileContent != "" {
				content := task.Steps.DockerfileContent
				if strings.Contains(content, "{{jar_name}}") || strings.Contains(content, "{{jar_path}}") {
					jarRel := detectJar(path, task.Steps.ArtifactDir)
					if jarRel == "" {
						mu.Lock()
						if buildErr == nil {
							buildErr = fmt.Errorf("服务 %s 未在产物目录找到可构建的 jar", svc)
						}
						mu.Unlock()
						return
					}
					// jarRel 为相对构建上下文的路径（如 pkg/ysh-gateway.jar）；jarBase 取含扩展名的真实文件名（ysh-gateway.jar），
					// 模板直接以 {{jar_name}} 引用（不再追加 .jar），避免拼出 ysh-gateway.jar.jar
					jarBase := jarRel
					if idx := strings.LastIndex(jarRel, "/"); idx >= 0 {
						jarBase = jarRel[idx+1:]
					}
					logger.log(fmt.Sprintf("  [识别] %s 主 jar: %s", svc, jarRel))
					content = strings.ReplaceAll(content, "{{jar_path}}", jarRel)
					content = strings.ReplaceAll(content, "{{jar_name}}", jarBase)
				}
				// {{workdir}} 替换为服务名，不受 jar 条件限制
				content = strings.ReplaceAll(content, "{{workdir}}", svc)
				os.WriteFile(dfPath, []byte(content), 0644)
			}

			if err := runner.runCmd(logger, path, "docker", "build", "-t", img, "."); err != nil {
				mu.Lock()
				if buildErr == nil {
					buildErr = fmt.Errorf("构建 %s 失败: %v", svc, err)
				}
				mu.Unlock()
				return
			}
			mu.Lock()
			images = append(images, img)
			mu.Unlock()
			logger.log(fmt.Sprintf("  [完成] %s", img))
		}(svcName, svcPath, fullImage)
	}

	wg.Wait()
	if buildErr != nil {
		return nil, buildErr
	}
	return images, nil
}

// detectJar 在服务的构建上下文目录中识别待启动的主 jar，返回相对 svcPath 的斜杠路径。
// 产物目录支持候选链：无通配符候选的产物整目录落盘于 svcPath/<basename>/，优先在其中
// 非递归查找（不深入 lib 等子目录）；glob 候选（如 target/*.jar）的文件平铺于 svcPath 根，
// 其次在根下非递归查找；最后递归兜底（跳过 lib/ 依赖目录），覆盖旧配置整服务目录复制的场景。
func detectJar(svcPath, artifactDir string) string {
	for _, cand := range splitArtifactCandidates(artifactDir) {
		if containsGlob(cand) {
			continue // glob 候选无固定落盘目录，产物平铺于 svcPath 根，由下一步覆盖
		}
		if rel := scanJars(svcPath, filepath.Join(svcPath, filepath.Base(filepath.Clean(cand))), false); rel != "" {
			return rel
		}
	}
	if rel := scanJars(svcPath, svcPath, false); rel != "" {
		return rel
	}
	// 兜底：旧配置（未指定产物目录，整个服务目录被复制）时递归查找
	return scanJars(svcPath, svcPath, true)
}

// scanJars 扫描 dir 下的 *.jar（recursive 控制是否递归，递归时跳过 lib 依赖目录），
// 过滤 sources/javadoc/original，多个候选取体积最大者（Spring Boot fat jar 通常最大），
// 返回相对 base 的斜杠路径；无则返回 ""。
func scanJars(base, dir string, recursive bool) string {
	var candidates []string
	if recursive {
		filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
			if err != nil || info == nil {
				return nil
			}
			// 跳过 lib 依赖目录：外置依赖场景主 jar 与 lib 平级，避免误选体积最大的依赖 jar
			if info.IsDir() {
				if info.Name() == "lib" {
					return filepath.SkipDir
				}
				return nil
			}
			if isMainJar(info.Name()) {
				candidates = append(candidates, p)
			}
			return nil
		})
	} else {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return ""
		}
		for _, e := range entries {
			if !e.IsDir() && isMainJar(e.Name()) {
				candidates = append(candidates, filepath.Join(dir, e.Name()))
			}
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	best := candidates[0]
	var bestSize int64 = -1
	for _, c := range candidates {
		if fi, err := os.Stat(c); err == nil && fi.Size() > bestSize {
			bestSize = fi.Size()
			best = c
		}
	}
	rel, err := filepath.Rel(base, best)
	if err != nil {
		return ""
	}
	return filepath.ToSlash(rel)
}

// isMainJar 判断文件是否可作为启动 jar（排除源码包/文档包/shade 原始包）
func isMainJar(name string) bool {
	lower := strings.ToLower(name)
	if !strings.HasSuffix(lower, ".jar") {
		return false
	}
	for _, skip := range []string{"sources", "javadoc", "original"} {
		if strings.Contains(lower, skip) {
			return false
		}
	}
	return true
}

// ─── Step 5: Docker Push（并发）───────────────────────────────────

func execDockerPush(runner *buildRunner, logger *stepLogger, task *BuildTask, images []string) error {
	// docker login
	if task.Harbor.Pass != "" {
		if err := dockerLogin(logger, task.Harbor); err != nil {
			return fmt.Errorf("docker login 失败: %v", err)
		}
	}

	var mu sync.Mutex
	var wg sync.WaitGroup
	var pushErr error

	for _, img := range images {
		wg.Add(1)
		go func(image string) {
			defer wg.Done()
			logger.log(fmt.Sprintf("  [并发] 推送: %s", image))
			if err := runner.runCmd(logger, "", "docker", "push", image); err != nil {
				mu.Lock()
				if pushErr == nil {
					pushErr = fmt.Errorf("推送 %s 失败: %v", image, err)
				}
				mu.Unlock()
				return
			}
			logger.log(fmt.Sprintf("  [完成] %s", image))
		}(img)
	}

	wg.Wait()
	return pushErr
}

// ─── 工具函数 ─────────────────────────────────────────────────────

func sshToHTTPS(gitURL string) string {
	// git@host:group/project.git → https://host/group/project.git
	if strings.HasPrefix(gitURL, "git@") {
		rest := strings.TrimPrefix(gitURL, "git@")
		if idx := strings.Index(rest, ":"); idx > 0 {
			host := rest[:idx]
			path := rest[idx+1:]
			return fmt.Sprintf("https://%s/%s", host, path)
		}
	}
	// ssh://git@host:port/group/project.git → https://host/group/project.git
	if strings.HasPrefix(gitURL, "ssh://git@") {
		rest := strings.TrimPrefix(gitURL, "ssh://git@")
		if slashIdx := strings.Index(rest, "/"); slashIdx > 0 {
			hostPart := rest[:slashIdx]
			path := rest[slashIdx+1:]
			if colonIdx := strings.Index(hostPart, ":"); colonIdx > 0 {
				hostPart = hostPart[:colonIdx]
			}
			return fmt.Sprintf("https://%s/%s", hostPart, path)
		}
	}
	return gitURL
}

func buildCloneURL(task *BuildTask) string {
	cred := task.Steps.GitCredential
	gitURL := task.Steps.GitURL

	// ssh_key 类型：保持原 SSH 地址
	if cred != nil && cred.Type == "ssh_key" {
		return gitURL
	}
	cloneURL := sshToHTTPS(gitURL)
	if cred == nil || cred.Secret == "" {
		return cloneURL
	}
	switch cred.Type {
	case "token":
		return strings.Replace(cloneURL, "https://", fmt.Sprintf("https://%s@", cred.Secret), 1)
	case "password":
		return strings.Replace(cloneURL, "https://", fmt.Sprintf("https://%s:%s@", cred.Username, cred.Secret), 1)
	default:
		return cloneURL
	}
}

// writeDeployKey 将 ssh_key 凭据写入独立临时目录（0600），返回密钥路径与清理函数。
// 密钥不放入 buildDir，避免 git clone 目标目录（/workspace）非空而拒绝克隆。
func writeDeployKey(task *BuildTask) (string, func()) {
	noop := func() {}
	cred := task.Steps.GitCredential
	if cred == nil || cred.Type != "ssh_key" || cred.Secret == "" {
		return "", noop
	}
	tmpDir, err := os.MkdirTemp("", "git_deploy_key_*")
	if err != nil {
		return "", noop
	}
	keyPath := filepath.Join(tmpDir, "id_rsa")
	content := cred.Secret
	if !strings.HasSuffix(content, "\n") {
		content += "\n"
	}
	if err := os.WriteFile(keyPath, []byte(content), 0600); err != nil {
		os.RemoveAll(tmpDir)
		return "", noop
	}
	return keyPath, func() { os.RemoveAll(tmpDir) }
}

// maskGitURL 脱敏：将 https://user:pass@host/... 中的凭据替换为 ***
func maskGitURL(u string) string {
	if idx := strings.Index(u, "://"); idx > 0 {
		rest := u[idx+3:]
		if atIdx := strings.Index(rest, "@"); atIdx > 0 {
			return u[:idx+3] + "***@" + rest[atIdx+1:]
		}
	}
	return u
}

// execPublishDist 发布前端产物：先备份旧版本（web_dir → web_dir.bak），再 cp -a 复制新 dist，
// 成功清理备份、失败自动回滚旧版本。cp -a 由系统实现，远快于逐文件 Go 拷贝。
func execPublishDist(logger *stepLogger, productDir, webDir string) error {
	src := filepath.Join(productDir, "dist")
	if _, err := os.Stat(src); err != nil {
		return fmt.Errorf("产物目录不存在: %s", src)
	}
	bak := webDir + ".bak"

	// 1) 备份旧版本（同文件系统 rename 瞬间完成）
	if _, err := os.Stat(webDir); err == nil {
		if err := os.RemoveAll(bak); err != nil {
			return fmt.Errorf("清理旧备份失败: %v", err)
		}
		if err := os.Rename(webDir, bak); err != nil {
			return fmt.Errorf("备份旧版本失败: %v", err)
		}
		logger.log(fmt.Sprintf("  已备份旧版本: %s → %s", webDir, bak))
	}

	// 2) 创建新目录并复制（cp -a 保留权限/符号链接）
	if err := os.MkdirAll(webDir, 0755); err != nil {
		if _, e2 := os.Stat(bak); e2 == nil {
			os.Rename(bak, webDir) // 回滚
		}
		return fmt.Errorf("创建发布目录失败: %v", err)
	}
	logger.log(fmt.Sprintf("  cp -a %s/. → %s/", src, webDir))
	if out, err := exec.Command("cp", "-a", src+string(os.PathSeparator)+".", webDir+string(os.PathSeparator)).CombinedOutput(); err != nil {
		// 3) 失败：删除新目录，回滚旧版本
		os.RemoveAll(webDir)
		if _, e2 := os.Stat(bak); e2 == nil {
			os.Rename(bak, webDir)
		}
		return fmt.Errorf("发布失败: %v (%s)", err, strings.TrimSpace(string(out)))
	}

	// 4) 成功：清理备份
	os.RemoveAll(bak)
	logger.log(fmt.Sprintf("  发布完成: %s（旧版本备份已清理）", webDir))
	return nil
}

// copyDir 递归复制目录（带路径安全校验）
func copyDir(src, dst string) error {
	absDst, _ := filepath.Abs(dst)
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		relPath, _ := filepath.Rel(src, path)
		// 安全检查：确保目标路径不会逃逸 dst
		cleanRel := filepath.Clean(relPath)
		if strings.HasPrefix(cleanRel, "..") {
			return fmt.Errorf("路径不合法: %s", relPath)
		}
		dstPath := filepath.Join(absDst, cleanRel)
		if !strings.HasPrefix(dstPath, absDst+string(os.PathSeparator)) && dstPath != absDst {
			return fmt.Errorf("路径逃逸: %s", relPath)
		}

		if info.IsDir() {
			return os.MkdirAll(dstPath, info.Mode())
		}
		return copyFile(path, dstPath)
	})
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()

	_, err = io.Copy(out, in)
	return err
}

// ─── Docker 镜像清理（构建前执行）──────────────────────────────

// execCleanupImages 只清理本次构建涉及服务的旧镜像（每个服务仓库保留最新一个）
// 不能按整个命名空间清理：同一批次的并发构建共用 {project}-{env} 命名空间，
// 命名空间维度清理会把兄弟服务刚构建好的镜像删掉，导致推送时报「镜像本地不存在」。
// 非致命：清理失败不影响构建流程
func execCleanupImages(runner *buildRunner, logger *stepLogger, task *BuildTask, productDir string) {
	if task.Harbor.URL == "" {
		return
	}
	prefix := fmt.Sprintf("%s/%s/", task.Harbor.URL, task.ImageNamespace)
	targets := map[string]bool{}
	if entries, err := os.ReadDir(productDir); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				targets[prefix+e.Name()] = true
			}
		}
	}
	if len(targets) == 0 {
		logger.log("\n=== 清理旧镜像 ===\n未识别到本次构建的服务镜像，跳过清理")
		return
	}

	// 用 Repository 精确分组，不依赖 docker 的 reference 过滤（各版本对无 tag 的匹配行为不一致）
	output, err := exec.Command("docker", "images", "--format", "{{.Repository}} {{.ID}}").Output()
	if err != nil {
		logger.log(fmt.Sprintf("查询旧镜像失败（跳过清理）: %v", err))
		return
	}
	// docker images 默认按创建时间倒序，每个仓库第一条即最新，其余为旧版本
	keptIDs := map[string]string{}
	removeSet := map[string]bool{}
	for _, row := range strings.Split(strings.TrimSpace(string(output)), "\n") {
		fields := strings.Fields(row)
		if len(fields) < 2 || !targets[fields[0]] {
			continue
		}
		repo, id := fields[0], fields[1]
		if _, ok := keptIDs[repo]; !ok {
			keptIDs[repo] = id
			continue
		}
		// 同一镜像多 tag（如 latest 与构建 tag）时保留，不能把自己删掉
		if keptIDs[repo] == id {
			continue
		}
		removeSet[id] = true
	}
	var removeIDs []string
	for id := range removeSet {
		removeIDs = append(removeIDs, id)
	}

	if len(removeIDs) == 0 {
		logger.log(fmt.Sprintf("\n=== 清理旧镜像 ===\n范围: %s（本批 %d 个服务，各保留最新 1 个）\n无旧镜像需清理",
			prefix, len(targets)))
		return
	}
	logger.log(fmt.Sprintf("\n=== 清理旧镜像 ===\n范围: %s（本批 %d 个服务，各保留最新 1 个）\n发现 %d 个旧镜像待删除",
		prefix, len(targets), len(removeIDs)))

	// 分批删除（避免参数过长）
	batchSize := 10
	for i := 0; i < len(removeIDs); i += batchSize {
		end := i + batchSize
		if end > len(removeIDs) {
			end = len(removeIDs)
		}
		batch := removeIDs[i:end]
		args := append([]string{"rmi", "-f"}, batch...)
		rmiCmd := exec.Command("docker", args...)
		runner.register(rmiCmd, "")
		if out, err := rmiCmd.CombinedOutput(); err != nil {
			logger.log(fmt.Sprintf("删除批次 %d-%d 部分失败: %v\n%s", i+1, end, err, string(out)))
		}
		runner.unregister(rmiCmd)
	}
	logger.log(fmt.Sprintf("清理完成: 删除了 %d 个旧镜像", len(removeIDs)))
}

// AgentVersion Agent 版本号，编译时可通过 -ldflags -X main.agentVersion=v1.0.0 覆盖
var agentVersion = "v1.0.0"
