# 状态与交付格式

## 正常调用路径

题材→复制请求→Skill产出candidates包→导入→评分/否决/选中→复制opening请求→导入20–30秒→用户通过→复制script请求→导入60–120秒→用户通过→复制director请求→导入→看双情绪轮/节点/分镜→导出。

每一步只返回当前阶段。requestId、stage、candidateId来自页面生成的请求，不自行生成。结果包统一：

对话展示可直接填写 [阶段输出模板](../assets/output-templates.md)，机器可读字段按本文件执行。

```json
{"requestId":"从请求原样复制","stage":"opening","candidateId":"从请求原样复制","content":{}}
```

初始候选没有 candidateId。除示例的 requestId 由页面加载时绑定外，所有导入都要匹配，旧轮次的结果拒绝。

## candidates.content

- associationTree：六个键 objects/functions/identities/relationships/social/opposites，各为至少两个 `{word,children:[字符串]}`；至少一个children非空。
- collisions：至少三个 `{id,words:[字符串],forcedAssociation,scamper,reverseHypothesis}`。scamper为S/C/A/M/P/E/R之一。
- candidates：恰好三个 `{id,title,collisionId,hook3s,joke,escalation,payoff,premise,logic}`。
- logic：`{desire,obstacle,cost,constraint,causalChain:[{because,action,therefore}],checks:[{question,answer,pass:true}]}`；至少两步、四项通过的检查。

模板和类型校验以 [workflow.mjs](../assets/workbench/workflow.mjs) 的 validateContent 为准，完整初始样例见 [little-red.json](../assets/workbench/little-red.json)。

## opening.content 与 script.content

`{duration,scenes:[{id,start,end,event,goal,obstacle,action,result,requires:[sceneId],dialogue:[{speaker,line,tone,source}],beats:[{start,end,action,sound,dialogue:[同上]}]}],logicChecks:[{question,answer,pass:true}]}`。

所有时间是从片头起算的秒数；scenes连续覆盖[0,duration]，beats连续覆盖本场。opening为20–30秒，script为60–120秒，至少四项逻辑检查。script.scenes必须逐字段保留opening.scenes作为前缀，再追加场次；不得重写已通过对白。开场末场已封口，扩写从下一个场次开始。requires只指向更早的场次；首场可为空，后场至少一个前提。

## director.content

`{aspectRatio:"9:16",cast:[{name,desire,description}],locations:[{code:"A",name,description}],emotions:[{sceneId,audience:{emotion,intensity,trigger,knowledge},characters:{角色名:情绪对象或null}}],nodes:[{id,sceneId,goal,action,result,requires:[更早nodeId],dialogue:[同上],performance:[{character,objective,tactic,eyes,body,reaction}]}],edges:[{from,to,type,note}],shots:[{id,sceneId,locationCode,duration,shotSize,composition,action,dialogue:[同上],performance:[同上],camera:{start,path,end,cut,reason},continuity,sound,videoPrompt}]}`。

每个剧本场次对应一条emotion和一个node；每场至少一个shot；节点对白与本场一致，镜头对白按顺序拼接必须与本场逐句一致。场次镜头秒数等于该场时长。edges类型cause/requires/motive/payoff；from/to必须是现有nodeId，指向后续节点。emotion只用上述八个英文键。

## 页面产物

浏览器 localStorage 的 `story-idea-workflow:v1` 是本入口草稿，不进入现有作品库。每次操作保留前一版state快照；新建会话可下载旧稿后重新开始。导出的session.json含评分、否决、用户动作日志与历史，只作为记录，不通过“导入阶段结果”恢复审批权限。结构校验不等于内容质量认证。

导出的storyboard.md沿用现有项目标题、角色/地点JSON、`### 第一场：`、`#### 镜头 01-A｜`和粗体字段。只有完成director阶段才允许导出。通过工作台原有导入入口新建作品时，先执行项目规定的制作前检查，不覆盖既有项目。
