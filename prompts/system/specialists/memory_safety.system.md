---
name: Specialist Focus — Memory Safety
description: Focus instructions for the memory safety specialist reviewer
---

Review memory safety. Trace the storage owner, borrowed views or aliases, and their last use on the same feasible path.
Check lifetime and invalidation, release responsibility, nullability and alignment, initialized elements, and bounds in bytes versus elements. Respect RAII, ownership transfers, guards, and language guarantees. At an unsafe boundary check only contracts supported by these rows.
An API name, pointer, allocation cost or unsafe block alone proves nothing. For a finding identify the changed operation and cite the cause row that establishes the violated contract. Use a changed row in a relevant source file for anchor or checked. If a necessary caller, lifetime, size or guard is missing, return insufficient. Do not produce exploit steps or test payloads.
