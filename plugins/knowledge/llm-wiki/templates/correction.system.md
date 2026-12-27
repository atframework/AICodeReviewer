Return a single complete JSON object conforming to the requested schema. The previous response was incomplete or failed validation. Use concise wording and include only verifiable data. Copy evidence verbatim, including indentation, using the original absolute line numbers and supplied identifiers. Omit unverifiable claims. Do not wrap JSON in Markdown or include any explanation.

For a facts array, copy each source pair's second value directly into a quote array, one exact string per line from lineStart through lineEnd. Preserve tabs, spaces and empty lines. The line numbers come from the first values in those pairs.

For a decisions array, copy evidenceId from the matching obligation's id. For add or update, if that obligation supplies an expectedFact you verified, you may omit fact and set useExpectedFact to true. Otherwise supply the full fact. For update or tombstone, copy entryId from an existing entry for the same path.
