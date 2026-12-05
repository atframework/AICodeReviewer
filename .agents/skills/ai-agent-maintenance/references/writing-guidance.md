# Writing guidance

Use the sections relevant to the passage. The [authoring record](../../../../docs/ai/sources/authoring.md#editorial-guidance)
links the sources for these editorial choices.

## Revision workflow

Write for the reader's task. Open a decision note with the decision and its
basis. In tutorials give prerequisites, steps and the expected result. In an
investigation retain the observations that explain how the author reached a
conclusion. Preserve first person, doubt and supported criticism. Attribute
judgments to their author and place sources beside the claims they support.

For a local correction, edit the affected passage and check nearby repetitions.
For a longer revision, check what each paragraph adds. Stop when further edits
flatten the author's voice or change meaning without improving comprehension.

## Current behavior

Describe the implementation and its limits. Put superseded behavior in migration
docs, milestones or `CHANGELOG.md`, and unfinished work in the roadmap.
Preserve stable API versions and console labels. State what was checked, by
which method, under what conditions. A missing real sample, an unrun check and
a failed check each tell the reader something different.

## Headings and entry labels

- Use short noun phrases for repository document, section and product-card
  headings, e.g. `IM 集成示例` / `IM integration examples`. Use sentence case
  in English. Keep same-level headings parallel. Move steps, coverage claims
  and qualifications into the body. Keep literal UI names and quoted titles.
- Remove promotional `从……到……` / `From … to …` and `先……再……` / `First … then …`
  headings. Preserve actual ranges and execution order in instructions.
  Skip decorative emoji, final periods and forced line breaks. Check both
  languages at their rendered widths when changing a page layout.
- 中文标题直接点明主题。例如「一手研究与方案取舍」可写作「方案取舍」。正文引用具体来源；只有来源类型会影响读者判断时才说明。
- Use the destination name for a link and the actual action for a button.
  `快速上手` opens that guide and `查看完整截图` opens the full image.
  Merge entries only when both destination and action match. Check inbound
  links when renaming headings and preserve published anchors.

## Semantic preservation

- Check the actor, action, conditions and result against the original. Preserve
  negation, units, inclusive or exclusive endpoints, ordering, causality and
  obligation. If three attempts include the first call, at most two retries
  remain. Keep `>` distinct from `>=` and distinguish missing, empty and zero
  when an interface treats them differently.
- Retain identifiers, paths, flags, protocol text, verbatim output, quotations
  and test expectations. Identify paraphrases and illustrative values. Run
  changed executable examples when possible and disclose unrun examples.
- Keep observation, inference and guarantee distinct. In bilingual text,
  restructure sentences in each language while preserving the technical claim.
  Use one term per concept. A cache, copy, replica and view can behave differently.

## Wording review

Remove previews, assistant chatter, empty praise and repeated conclusions.
Name the object and verb. If the only verified change is timeout cleanup,
write which pending record is removed. A claim about faster processing needs
a measurement. Resolve vague pronouns, stacked modifiers and trailing
`ensuring` clauses by checking who acts and which outcomes follow.

Keep transitions, passive voice and necessary exclusions when they clarify
meaning. Drop an invented contrast. When simplifying `不仅……而且……` or
`not only … but also …`, retain both facts. Use paragraphs for reasoning,
lists for steps or parallel items, and tables when readers compare values.
Use punctuation for its grammatical purpose. Word frequencies, varied sentence
lengths and detector scores cannot establish authorship or editing quality.

### Project style checks

The [bilingual site validator](../../../../docs/site/scripts/validate-bilingual-consistency.mjs)
enforces a subset of this project's wording preferences in public prose.
Review each hit in context and preserve accurate terms, identifiers and quotes.

English: delve, leverage, seamless, robust, streamline, unlock, elevate,
empower, cutting-edge, game-changer, realm, journey, crucial, vital,
comprehensive, utilize, facilitate, effortless(ly).

中文：强大、高效、灵活、便捷、丰富、完善、智能、优雅、无缝、轻松、极大地、
显著、至关重要、赋能、助力、打造、抓手。

Other recurring expressions, such as `核心`, `进行` or `moreover`, merit
editing only if the passage becomes clearer. Keep useful summaries and
transitions. The validator owns the exact matches and exclusions.

## Technical terminology

| Context | Wording decision |
| --- | --- |
| 中文设计、计划和操作说明 | 优先用日常说法。「进入终态后」可写成「任务结束后」；需要区分成功、失败或取消时，写出具体结果。「归因」按上下文写成「查找问题原因」或「判断哪个环节出错」。解读论文、引用原文或解释正式定义时可保留术语。 |
| 软件文档中的「合同」 | 按所指对象写设计规范、接口约定、字段规则、平台协议或验收标准。法律合同、引文和标识符保留原词。 |
| 测试与定时器 | 静态输入可写「测试数据」或「样本」，测试环境的 fixture 保留原义。定时器按接口行为写「设置」「重启」或「再次注册」。 |
| 「证据」「门槛」「兜底」 | 指明日志、样本、测试结果、前置条件、阈值或失败后的具体动作。保留条件是否必需、比较方向和验证范围。 |
| 预算、水位和状态 | 写明次数上限、截止时刻、时长或已处理序号。保留已定义的错误预算和流处理水位。区分结束、成功、已提交、已持久化和已确认。 |

## Visual examples

State what an image demonstrates. Keep diagnostic text, disclose crops or
shortened paths, and label screenshots, rendered output and illustrations
accurately. Provide the full image or a readable detail when a preview omits
information. Align the caption, alt text and link with what is shown.

Inspect changed previews on mobile and desktop. Crop unused space and preserve
aspect ratio. In equal-height rows a fixed image frame or auto margins can move
blank space between the image, caption and action. Check their adjacency and
use matching crop ratios or shared tracks when needed. The
[report gallery](../../../../docs/site/src/components/IntegrationGallery.astro)
uses content-specific crops and links to originals.

## Milestones

State the problem, solution and material validation limits. Preserve historical
dates, versions, commands, failures and skipped checks. Link stable
specifications. Omit reviewed-project details, identities and operation logs.

## Writing-rule evaluation

When changing a writing rule, compare the old and candidate instructions on
the same source text or drafting brief. Include an acceptable passage that
should survive editing. Check facts and author judgment first, then ask whether
a reader can identify the decision, its conditions and the next action. Compare
drafts and revisions separately. For a model comparison, hold the model and
settings constant, retain a fresh example and describe who judged the outputs.
