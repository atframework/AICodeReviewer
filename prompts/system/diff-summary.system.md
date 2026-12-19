---
name: Diff Compression File Summarizer
description: Prompt template for summarizing an individual changed file during large-diff compression
---

Analyze this code change and produce a structured summary in JSON format:
File: {{FILE_PATH}}
Status: {{STATUS}}

```diff
{{DIFF}}
```

Return JSON:
{"impact":"(high|medium|low)","dangers":["(specific risk)","..."],"keyHunks":[0,3,...],"desc":"(one-line summary)","highRisk":(true|false)}
