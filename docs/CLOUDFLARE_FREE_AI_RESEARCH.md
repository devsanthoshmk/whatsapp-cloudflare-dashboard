# Cloudflare free AI for WhatsApp orders

Researched 18 November 2026 against live first-party Cloudflare sources. This is research only: no inference calls, account changes, bindings, or configuration changes were made.

## Answer

**Start by evaluating `@cf/google/gemma-4-26b-a4b-it` as the balanced free-tier text + image model.** Its current model page explicitly lists vision, function calling, reasoning, a 256,000-token context, and zero data retention. Its price is 9,091 neurons per million input tokens and 27,273 per million output tokens ($0.10/$0.30). It is not in the current pricing page's list of models requiring a paid billing method. This is a fit/cost recommendation, not a measured claim that it beats Gemini or every other model on handwriting. [1][2]

**The free allowance is 10,000 neurons per day, not 10,000 requests.** It resets at 00:00 UTC (05:30 IST). Treat this as one account budget across models and applications, not a fresh allowance for each Worker or model. On Workers Free, further inference fails when the allowance is exhausted; upgrading is required to continue. On Workers Paid, usage above the daily allocation costs $0.011 per 1,000 neurons, in addition to the Workers plan's minimum $5/month. [1][3]

**No credit card is required to start on the free platform and use eligible Workers AI models within the free allocation.** Cloudflare's plans page explicitly says “Start building for free — no credit card required”; Workers AI pricing confirms inclusion in Workers Free. This does not apply to every model or every Cloudflare product. R2 has a separate subscription/checkout flow and monthly usage billing; do not interpret a no-card AI answer as a guarantee that an R2 deployment needs no payment setup. [1][4][5]

## Capacity: illustrative, not promised requests/day

Using the exact published Gemma 4 neuron rates: [1]

```text
neurons/call = (input_tokens × 9091 + output_tokens × 27273) / 1,000,000
calls/day = floor(10000 / neurons_per_call)
```

| Assumed total input/output per call | Neurons/call | Whole calls/day |
| --- | ---: | ---: |
| 1,000 input + 300 output | 17.2729 | 578 |
| 3,000 input + 700 output | 46.3641 | 215 |
| 6,000 input + 1,200 output | 87.2736 | 114 |

These are arithmetic estimates, assuming the entire daily budget is available, one generation per batch, and no other AI usage. The commonly rounded “about 579 / 216” numbers round the quotient; 578 / 215 are the whole calls that fit the published rates without exceeding 10,000 neurons.

For this project's typical one-call batch, that means approximately 114–578 batches/day under these assumptions. Fifteen messages is a batch maximum, not a guaranteed occupancy or fixed token count. Multiplying the first row by 15 gives an illustrative ceiling of 8,670 messages/day only if every batch really contains 15 messages **and** stays within that token budget. This is not a realistic promise for 15 images or scanned pages.

Input includes instructions, history, catalogue/context, extracted document text, and any image representation charged by the model. Cloudflare's price/model pages do not establish a fixed “5 MB photo = N tokens” conversion. Therefore no defensible fixed free images/day or scanned PDFs/day follows from the project's 5 MB/file and 10 MB/batch caps. Multiple pages, reasoning/output length, retries, and OCR-then-LLM stages can consume substantially more. Measure actual usage and neuron totals before setting production capacity; leave a safety margin. [1][2]

## Model choices and trade-offs

| Role | Model | Why / limitation |
| --- | --- | --- |
| Recommended first evaluation | `@cf/google/gemma-4-26b-a4b-it` | Vision plus text, function calling, relatively economical output. Modern balanced candidate; extraction accuracy still requires evaluation. [1][2] |
| OCR-specific optional stage | `@cf/moondream/moondream3.1-9B-A2B` | Official description explicitly names OCR and structured output. API takes an image URL/data URI and question; it is not a native PDF parser. Costs 27,273 input / 90,909 output neurons per million, before any second extraction model. [1][6] |
| Older budget vision alternative | `@cf/meta/llama-3.2-11b-vision-instruct` | 4,410 input / 61,493 output neurons per million. Cheaper input than Gemma 4, but more expensive output; not unconditionally cheaper overall. Requires explicit acceptance of Meta terms via the documented `prompt: "agree"` request. No such request was made here. [1][7] |
| Text-only cheap extraction candidate | `@cf/qwen/qwen3-30b-a3b-fp8` | 4,625 input / 30,475 output neurons per million; useful after OCR or for text-only batches, not a replacement for image handling. [1][8] |

Qwen 3.8 27B is also currently in the catalogue with vision, but its 40,909 input / 290,909 output neuron rates are much less attractive for stretching this free budget. Do not confuse Qwen 3 text-only with Qwen 3.8 vision. Newer does not automatically mean best free capacity. [1][8]

The current pricing page explicitly requires a paid billing method (Workers Paid or prepaid AI Gateway credits) for Kimi K2.6/K2.7 Code, GLM 5.2/5.3/5.3 Flash, listed DeepSeek V4/V4.1 models, and Inkling 2 Small. “Workers AI has a free tier” does not mean every catalogue model works without payment setup. [1]

## PDF and OCR: important migration gap

`env.AI.toMarkdown` is available through an AI binding or REST API; PDF is a supported format. The binding can take a PDF Blob read from R2 and returns converted data or an error, including an estimated document token count. Most format conversion is free. Image conversion can invoke Workers AI and consume its allowance. [9][10][11]

**PDF support is not a documented guarantee of scanned-PDF OCR.** The current implementation description says PDFs are parsed page by page: extract metadata, try a tagged `StructTree`, otherwise extract existing text as-is. It does not describe rasterizing image-only pages and OCRing them. Thus text PDFs are a good `toMarkdown` path; for scanned PDFs, plan for a separate page-rendering/OCR path or retain the existing capable provider. Do not pass PDF bytes to a vision model's image field and assume they work. [12]

Image `toMarkdown` is also not equivalent to faithful order transcription: the documented pipeline resizes large images toward 1280×720, uses `@cf/facebook/detr-resnet-50` object detection, then Gemma 4 image description/summarization. Prefer direct extraction/OCR prompts for quantities, product codes, handwriting, and tables rather than relying on generic summaries. [12]

No universal file-size/page-count guarantee was established in the cited conversion pages. The application’s 5 MB/10 MB limits are not proof of provider compatibility. Validate format, page count, memory, and conversion errors; cap pages and extracted text. PDF rasterization inside a Free Worker may be impractical under its CPU/memory limits. [10][13]

## Structured JSON and order safety

Gemma 4's model schema exposes `response_format` and tools, and the model advertises function calling. However, the general JSON Mode page's explicit supported-model list does not include Gemma 4 and warns that schema satisfaction can fail. Therefore do not promise guaranteed strict JSON from this candidate merely because a generic parameter exists: verify the actual endpoint and schema, validate the response in application code, and handle errors/retries within the neuron budget. [2][14]

Engineering recommendation: evaluate representative handwritten orders, local-language/mixed-language messages, blurry photos, multi-page scans, quantities, units, and catalogue names. Require confirmation for ambiguous items. Use D1 catalogue prices and deterministic totals as the authority; model-produced prices should remain estimates, never invented final quotes. Cloudflare's model descriptions are not an accuracy guarantee for this customer's handwriting or business domain. No benchmark or inference evaluation was performed in this research.

## Other free-tier constraints

- Workers Free: 100,000 incoming requests/day per account, 10 ms CPU per invocation, 128 MB isolate memory. Network waiting is not CPU execution time; parsing/base64/PDF processing still uses CPU and memory. These are separate from AI neurons. [3][13]
- Workers AI standard text generation defaults to 300 requests/minute and image-to-text to 720/minute; this is a burst/rate limit, not the daily free capacity. Wrangler local-mode model inference also counts toward AI limits. [15]
- D1 is available on Free: 5 million rows read/day, 100,000 rows written/day, 5 GB total storage. SQLite-backed Durable Objects are available on Free too; old advice that every Durable Object requires Paid is outdated. Their own quotas still apply. [3]
- R2 is separately metered with a checkout/subscription; its free usage is not the same thing as a Workers Free hard cap. A wholly free AI component does not guarantee a wholly free WhatsApp/R2 application. [3][5]
- Embeddings/RAG are not required merely to extract orders. If added, embeddings consume the same AI budget. Avoid adding Vectorize just to answer this question: the current Workers pricing page has contradictory Vectorize availability prose versus a Free quota table, so verify its dedicated current product docs before promising a no-card RAG stack. [1][3]

## Primary sources

All accessed 18 November 2026. Page update dates below are those actually shown, not inferred release dates.

1. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) — updated 12 Nov 2026; free neurons, reset, overage behavior, paid-method exceptions, exact model rates.
2. [Gemma 4 model](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/) — vision, tools, reasoning, context, API schema; no visible update date.
3. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) — updated 13 Nov 2026; Free/Paid, $5 minimum, D1/DO/R2 and other product quotas.
4. [Cloudflare plans](https://www.cloudflare.com/plans/) — first-party “no credit card required” statement; no visible update date.
5. [R2 get started](https://developers.cloudflare.com/r2/get-started/) — updated 12 Nov 2026; separate subscription and checkout.
6. [Moondream 3.1 model](https://developers.cloudflare.com/workers-ai/models/moondream3.1-9B-A2B/) — OCR description and image/query interface; no visible update date.
7. [Llama 3.2 11B Vision](https://developers.cloudflare.com/workers-ai/models/llama-3.2-11b-vision-instruct/) — capabilities, image schema, explicit licence acceptance; no visible update date.
8. [Current Workers AI catalogue](https://developers.cloudflare.com/workers-ai/models/) — updated 12 Aug 2026; currently returned entries include Qwen 3, Qwen 3.8, Gemma 4, and Moondream 3.1. Live pricing/model pages take precedence over assumptions based on older catalogues.
9. [Markdown conversion pricing](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/) — updated 21 Apr 2026.
10. [Markdown conversion binding](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/usage/binding/) — updated 13 Jul 2026; R2/PDF example, binding and response fields.
11. [Supported conversion formats](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/supported-formats/) — updated 21 Apr 2026.
12. [Conversion implementation](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/how-it-works/) — updated 15 Oct 2026; PDF text extraction and image preprocessing/model pipeline.
13. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) — live account, CPU and memory limits.
14. [JSON Mode](https://developers.cloudflare.com/workers-ai/features/json-mode/) — updated 14 Sep 2026; supported list, failure caveat, no streaming.
15. [Workers AI limits](https://developers.cloudflare.com/workers-ai/platform/limits/) — updated 17 Sep 2026; task/model rate limits and local inference accounting.
