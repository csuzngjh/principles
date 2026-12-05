# Principles Disciple 高阶配置指南

PD 工作区配置统一使用 `.pd/config.yaml`。使用 `pd config doctor` 检查实际配置，使用 `profile:` 配置受支持的风险路径。拦截行为仍由 Owner 批准的 RuleHost 规则决定，不是由历史痛觉评分或信任分控制。

旧版 `.state/pain_settings.json` 已退役。轨迹存储和循环检测使用程序内置值，不需要把旧参数迁移到 YAML。Doctor 只报告旧文件存在，不会读取其内容、修改或删除该文件。

## ⚙️ 工作区目录配置

系统通过以下方式确定工作区目录：

### 配置文件（推荐）

创建 `~/.openclaw/principles-disciple.json`：

```json
{
  "workspace": "/home/user/my-workspace",
  "state": "/home/user/my-workspace/.state",
  "debug": false
}
```

### 环境变量

| 变量名 | 描述 | 示例 |
|--------|------|------|
| `PD_WORKSPACE_DIR` | 自定义工作区目录 | `/home/user/workspace` |
| `PD_STATE_DIR` | 自定义状态目录 | `/home/user/workspace/.state` |
| `DEBUG` | 启用调试日志 | `true` |

### 优先级

1. 环境变量 > 配置文件 > 默认值

### 调试日志

开启 `DEBUG=true` 后，日志会显示：

```
[PD:PathResolver] Using workspace from config file: /home/user/workspace
[PD:WorkspaceContext] Normalized workspaceDir: /home/user/clawd/memory -> /home/user/clawd
```
