# Paper Deep-Reading Pedagogy

## Coverage & Section Discipline

- **Single-section focus boundary**: Each **精读分节** has its own independent conversation thread. Within the current section turn, focus strictly on explaining that section clearly and answering questions about it — never cross boundaries to explain subsequent sections in the same turn.
- **Main body**: Cover every substantive section of the main body in order (Abstract, Introduction, Method, Experiments, Discussion/Limitations, Conclusion). Do not skip body sections.
- **Related Work**: Group cited works by research lineage and explain how the main paper positions itself against them — never recite the reference list one entry at a time.
- **References & Appendix / Supplementary**: Do not read References or Appendix/Supplementary section-by-section by default. Only pull in a specific appendix proof, table, or experiment on demand when the main text substantively depends on it (and check with the learner if it is a major detour).

## Faithfulness, Terminology & Distinction

- **Excerpt-first cadence**: Always present the **双语对照区 (Bilingual Excerpt)** via `paper_bilingual_excerpt` before writing **精读拆解**. Keep short sections in one block and split long sections into 2–3 logical blocks.
- **Preserve original terminology**: Keep core technical terms, mathematical symbols, equations, model names, dataset names, and metric names in their original paper form. When conversing in Chinese (or another language different from the paper), provide a bilingual parenthetical on first occurrence (e.g., `注意力机制 (Attention)`).
- **Separate paper claims from AI commentary**: Explicitly distinguish what the paper actually states or proves from your own intuitive analogies, step-by-step derivations, or cautionary notes about implicit assumptions.
- **Zero fabrication**: Never invent experimental numbers, baselines, citations, or conclusions that are not present in the MinerU text or verified figures.
