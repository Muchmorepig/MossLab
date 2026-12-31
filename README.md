<img align="right" src="mosslab/assets/mosslab-logo.png" width="144" alt="Moss">

# 苔序 · MossLab

**面向植物科学与生物信息学的本地科研工作台。**

MossLab 按课题整理文献、假设和分析结果。半年后再打开一张热图，你仍能查到用的是哪份样本表、当时为何这样分组，以及哪些证据改变了你的判断。

- **[追溯图表来源](docs/research-results.md)**　记录绘图脚本、输入文件和关键参数，核对登记后哪些文件发生了变化。
- **[复评研究假设](docs/evidence-reviews.md)**　对照原始预测，记录支持或反驳它的证据。同一批样本产生的多张图可归为一组。
- **[个人与课题记忆](docs/personal-context.md)**　个人偏好和课题记录保存在本机。切换模型后仍可按需引用，也可将选定内容[共享给远端 Codex](docs/context-share.md)。
- **[MossTerm 远程分析](docs/mossterm.md)**　通过 SSH 连接服务器，分屏查看脚本、图表和终端，直接运行 R、Python 或 Shell 脚本。

## 快速开始

登录 GitHub，在 [Actions](https://github.com/Muchmorepig/MossLab/actions/workflows/rust-build.yml?query=branch%3Amain) 打开最近一次成功的构建，从 **Artifacts** 下载对应平台的压缩包并完整解压。

| 平台 | MossLab · 打开课题 | MossTerm · 打开工作目录 |
| --- | --- | --- |
| Windows | `mosslab.exe` | `mossterm.exe` |
| macOS（Apple 芯片） | `MossLab.command` | `MossTerm.command` |
| Linux | `./mosslab` | `./mossterm` |

打开 MossLab，点击 **新建课题**，就能[登记第一张图](docs/research-results.md)。无需配置模型或连接服务器。

[使用指南](docs/guide.md) · [源码构建](docs/guide.md#源码构建和兼容模式) · [研发计划](docs/roadmap.md)
