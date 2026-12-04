# dsh-modpack 设计文档 · v1

整合包（modpack）概念的设计与实现规划。**当前状态：设计稿，待实现。**

## 阅读顺序

| 文档 | 内容 | 对应需求 |
|---|---|---|
| [v1-00-overview.md](v1-00-overview.md) | 背景、目标、术语、总体架构、**15 条决策** | 全局 |
| [v1-01-repo-structure.md](v1-01-repo-structure.md) | 整合包仓库的磁盘布局、命名、校验 | 需求 2 |
| [v1-02-plugins-txt.md](v1-02-plugins-txt.md) | 插件清单语法、SemVer range 生成 | 需求 2.2 |
| [v1-03-cordis-patch.md](v1-03-cordis-patch.md) | 配置层导出、**脱敏**、文本级合并 | 需求 2.3 |
| [v1-04-post-install.md](v1-04-post-install.md) | 分平台脚本、匹配优先级、执行约束 | 需求 2.4 |
| [v1-05-metadata-json.md](v1-05-metadata-json.md) | 元数据字段、DSH 兼容性声明 | 需求 2.5 |
| [v1-06-packer.md](v1-06-packer.md) | **打包流程**：session 模式 vs inline 模式 | 需求 3.1 |
| [v1-07-installer.md](v1-07-installer.md) | **安装流程**：inspect/plan/apply、冲突三选项、快照回滚 | 需求 3.2 |
| [v1-08-tools-skill.md](v1-08-tools-skill.md) | 14 个 Tool 的签名与 Skill 内容 | 需求 3 |
| [v1-09-plan.md](v1-09-plan.md) | 目录布局、分层规则、实施顺序、测试策略、**hack 清单** | 实施 |
| [v1-10-link-plugins.md](v1-10-link-plugins.md) | **软链接插件的实测流程、已有缺陷与下游加固方案**（含一课安全审计） | 需求 3.1 修订 |

## 一页纸摘要

```
profile  ──packer──▶  整合包仓库  ──installer──▶  profile
                        │
   metadata.json        │  身份 + DSH 兼容性
   plugins.txt          │  装什么（SemVer + 精确版本注释）
   cordis-patch/*.yml   │  怎么配（已脱敏）
   post-install/*.sh    │  插件之外要装什么（分平台，不自动执行）
   vendor/*.tar.gz      │  非 npm 插件制品
```

三条最关键的设计约束：

1. **对本机只读**。唯一例外是 `modpack_install`，且必须先 plan、先快照。
2. **脱敏默认开启**，命中键名或值形态即置空串，并在文件头列出被抹的键路径。
3. **token 经济**：JS 做确定性提取（清单、range、脱敏），LLM 只做判断；提供
   `modpack_summarize_configs` 让模型"看统计不看内容"。

## 待确认的开放问题

实现前若用户不反对，按文档里的决策执行。以下几条**可能**值得用户拍板：

| # | 问题 | 文档中的默认 |
|---|---|---|
| Q1 | git 源默认保留 URL 还是打成 tarball？ | 保留 URL（`--vendor-git` 可改） |
| Q2 | 装插件时 `package.json` 写 range 还是 exact？ | 写 range（`saveExact: false`） |
| Q3 | v1 是否需要内嵌编辑器 UI？ | 不做，只返回文件绝对路径 |
| Q4 | Skill 用 `ctx.skills.register()` 还是包内 `skills/` 目录？ | 用 register（与既有插件做法不同） |
| Q5 | `cordis-patch/` 按 bundle 分文件，还是单个大文件？ | 分文件 |

Q6–Q10 见 [v1-10 §8](v1-10-link-plugins.md#8-未决问题)（link 降级的 pin 取值、内容哈希比对、凭据文件处理、manifestVersion）。
