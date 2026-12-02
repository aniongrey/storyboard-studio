# 双情绪线与可拍的导演稿

理论来源：[Robert Plutchik, The Nature of Emotions, American Scientist 89(4), 2001](https://motricidadehumana.org/wp-content/uploads/2019/11/the_nature_of_emotions_plutchik_2001.pdf)。只借用八情绪及相对关系；以下数值与配色是创作界面约定，不是心理测量或模型预测。

顺时针：joy喜悦、trust信任、fear恐惧、surprise惊讶、sadness悲伤、disgust厌恶、anger愤怒、anticipation期待。相对：喜悦/悲伤、信任/厌恶、恐惧/愤怒、惊讶/期待。强度1–10；页面半径 r=150−12×强度，越靠中心越强。不要把半径当时长或效价。

每个场次一条观众记录、每角色一条记录或null。没有记录的角色段落断开连线，不能连过未出场段来暗示连续心理状态。两条线显示同一个场次数字，用实线/虚线及文字区分，不能只靠颜色。

字段模板：sceneId、audience:{emotion,intensity,trigger,knowledge}、characters:{角色名:{emotion,intensity,trigger,knowledge}|null}。trigger写可见事件，knowledge写该主体目前知情范围。角色激动不代表观众激动。

导演节点模板：sceneId、id、goal、action、result、requires、dialogue:[{speaker,line,tone,source}]、performance:[{character,objective,tactic,eyes,body,reaction}]。source明确画内/画外/所在空间。

镜头模板：id、sceneId、duration、shotSize、composition、action、dialogue、performance、camera:{start,path,end,cut,reason}、continuity、sound、videoPrompt。9:16构图写主体占比、上下层与视线空间；camera不是随意选“推拉摇移”，必须解释结束时新增了什么信息。固定镜头也写 reason。

逐镜检查：开场动作承接通过版本；对白逐字对账；人物左右/持物手/出入口一致；需要的线索先出现；反应有时间；对白与动作可并行的部分不重复加时，必须顺序的部分留时。默认不配乐，只保留明确归属的环境声和动作音效。

情绪变化导致事件修改时，先保留旧稿，说明受影响的因果节点；不得用拖动情绪点静默重写已经通过的剧情。
