# Git 技能管理器

在 DeepSeek Harness 的「插件 → Git 技能」页，从 Git 仓库发现并安装含 `SKILL.md` 的目录。参考 [hxlog/dsh-skills-tools](https://github.com/hxlog/dsh-skills-tools) 的按仓库管理和选择性导入流程，独立实现。

## 安装插件

需要 Git 和 DeepSeek Harness。从 0.1.2 起，宿主范围为 `>=0.3.0-rc.1 <0.4.0-0`。已逐版验证 0.3.0-rc.1 到 rc.4 的 Web 端，并在 macOS 的 rc.4 Desktop 原生窗口验证。该范围也包含 0.3.x 正式版，后续补丁版的预发布需单独核对。

可在 DSH 的插件安装页填写 [@nakiripolaris/dsh-git-skills](https://www.npmjs.com/package/@nakiripolaris/dsh-git-skills)，也可以按使用的配置选择下面一条命令。

**Desktop** 首次使用请先打开一次客户端。完全退出应用后执行命令，再重新打开应用。

```sh
dsh plugin --profile desktop add @nakiripolaris/dsh-git-skills --ignore-scripts
```

**Web** 执行命令后重启 Web 宿主。

```sh
dsh plugin --profile web add @nakiripolaris/dsh-git-skills --ignore-scripts
```

两个配置各自管理技能。若入口未出现，在「插件」中检查 `@nakiripolaris/dsh-git-skills` 是否已启用，刷新后重试。插件详情页也能管理技能。

## 使用系统代理

「插件 → Git 技能」顶部的「使用系统代理」默认开启。打开页面、窗口重新获得焦点或点击「重新检测」可查看当前代理。扫描 HTTPS 仓库和检查更新时会重新读取配置。检测仅表示找到代理设置，连通性以实际扫描为准。

- 优先检测 DSH 宿主所在电脑的手动代理，包括 macOS、Windows 当前用户和 Linux GNOME。未找到时依次检查宿主进程的 `HTTPS_PROXY`、`ALL_PROXY`、`HTTP_PROXY` 及其小写形式。支持 HTTP、HTTPS 和 SOCKS 代理。常用域名例外和 `NO_PROXY` 交给 Git 处理。
- 没有代理时按 Git 默认方式访问。仅检测到 PAC 自动配置或设置无效时会提示，不执行 PAC 脚本，代理连接失败也不会自动改为直连。
- 关闭后，下一次 HTTPS 拉取不再使用插件检测到的系统代理和代理环境变量。单独设置的 Git 代理仍按 Git 自身配置生效。SSH 和本地仓库不受此开关影响。
- 每个 DSH 配置独立保存开关。插件只在 `git-skills/proxy.json` 写入布尔值，不保存代理地址、账号或密码，不修改系统代理或全局 Git 配置。

## 安装第一个技能

1. 打开「插件 → Git 技能」。第一次会直接显示导入表单，之后点击「添加仓库」。
2. 填入 `Polaris-Leo/dsh-plugin-dev` 或完整的 HTTPS 仓库地址。分支留空使用默认分支，也可指定分支、标签或远端允许获取的完整提交号。子目录可填 `skills`。
3. 点「扫描仓库」，核对来源与提交，点「查看」预览 `SKILL.md`。在源仓库对应提交中检查脚本和依赖后，勾选信任的技能并安装。首次安装默认启用，仍遵守技能的调用权限。
4. 点击开关启停。用「检查更新 / 补装」重新扫描该来源，选择目录发生变化的技能或新的技能。更新保留启停状态。用「查看 → 移除技能 → 确认移除」删除当前配置中的快照。

也可输入 `https://github.com/owner/repo/tree/main/skills`、`git@github.com:owner/repo.git`、SSH URL、`file:///` 地址或本机 Git 仓库的绝对路径。分支名含斜线时，请分别填写仓库、分支及子目录。本机仓库只读取提交。私有仓库需事先配置本机非交互式 Git 凭据或 SSH 密钥并验证主机，地址不能嵌入令牌。

## 仓库已读取，技能显示「待核对」

从 0.1.4 起，若 DSH 暂时无法列出完整的技能目录，插件会自动重试两次。仍未恢复时可查看仓库和 `SKILL.md`，安装与更新暂时不可用。请检查 DSH 日志中的 `skill provider`、`skill root` 或 `failed to watch`，核实对应技能源的读取权限及目录监听状态。

修复后点「重新核对」，插件会沿用这次扫描的提交，不会再次拉取仓库。预览过期或已安装列表改变后需重新扫描。安装前和提交变更前都会复查完整目录，无法排除同名冲突时整批取消。

## 数据与边界

- 只允许宿主所有者访问，扫描与修改还需要可写配置。按需联网，手动检查更新。不会向远端写入，也不会执行仓库中的安装脚本。技能内容会影响 Agent 行为，请只安装可信来源。
- 每次扫描浅拉取一个版本。子目录限制扫描范围，仍可能下载整个提交。Git 临时包及索引使用 128 MiB 预算，扫描前另预留 64 MiB。大仓库建议单独建技能仓库。预览最多显示 65536 个字符。安装使用扫描时的 Git 对象，同一宿主最多同时保留四份预览，彼此独立。离开扫描页、十分钟到期或技能列表变更后需重新扫描。
- 读取 YAML 中的 `name`、`description`、`whenToUse`、`disable-model-invocation`、`user-invocable`。名称采用小写字母、数字和短横线。禁用时退出 DSH 技能目录，已写入对话的内容不会自动删除。项目同名技能可能优先。安装、更新、启停和移除会刷新已有会话的斜杠指令列表。
- 每个技能复制其目录内的文件，包括脚本与参考资料。请将依赖放在技能目录内。不会展开 Git LFS 指针。包含符号链接、子模块、Windows 保留设备名、非法路径或超过 1 MiB 的说明文件时跳过该目录。单次最多扫描 400 个技能，合计一万个文件、64 MiB。
- 同一名称只保留一个来源。切换分支或仓库时，请先移除旧来源。上游移除、改名或移动技能不会自动删除原有快照。
- 默认数据位置为 `~/.dsh/profiles/<profile>/git-skills/`。目录中的 `state.json` 保存来源、版本和启用状态，`snapshots/` 保存所选技能。更新与移除会清理旧快照，请勿直接在快照里编辑。插件停用后保存数据并退出注册。
- 写入通过 SQLite 事务互斥，进程退出时自动释放锁。共享配置的宿主监听状态文件变更。若快照损坏，可点「查看」核对提示并移除后重装。

## 本地开发

使用 Node.js 24 和 Git。在项目目录运行 `npm ci`、`npm test` 和 `npm pack`。打包时自动构建浏览器入口。测试使用临时本机仓库，不需要模型或网络。
