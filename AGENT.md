## Pi Dokana 开发与本地发布

- **开发仓库**：`/fast-home/chenjingjue/worksapce/pi-dokana-ts`；在此开发，修改或提交不会直接上线。
- **发布仓库**：`/fast-home/chenjingjue/worksapce/pi-dokana-release`；独立的 Git 工作树，使用自己的依赖和构建产物。`~/.local/share/pi-dokana` 是本地运行入口软链接，当前指向此发布仓库。
- **命令入口**：Fish 的 `pi-dokana` 函数调用 `~/.local/share/pi-dokana/scripts/pi-dokana`；`~/.local/bin/pi-dokana` 也链接到同一个 launcher。launcher 运行发布仓库的 `node_modules/.bin/pi`。`~/.pi/agent/settings.json` 通过 `~/.local/share/pi-dokana/packages/extension` 加载扩展的 `dist/index.js`，角色配置和提示词来自该扩展的 `dist/agents/`。

发布时，手动把选定改动带入发布仓库，在那里按锁文件安装依赖、构建并验证。软链接指向该仓库时，下一次启动会读取其中已有的构建产物和入口；改 TypeScript 或源角色文件需先在发布仓库重建。若另建发布目录，先验证再切换软链接。没有自动同步或自动发布。
