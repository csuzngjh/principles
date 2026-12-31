---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

控制中心可为默认运行模型选择最多三个有序备用模型。仅在已授权默认绑定的模型不可用时且没有可用语义结果时切换；不重放已经提交的任务，不改变独立绑定或研究调用的授权。
