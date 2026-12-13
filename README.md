# cache-tier-basis

Turn a provider usage payload into disjoint, priceable quantities, and check that they close against what the provider itself reported, before any rate is applied.

```ts
import { normalizeUsage, defineRateCard, priceUsage, formatUsd } from 'cache-tier-basis';

const rates = defineRateCard({
  id: 'prices-2026-01',
  usdPerMillionTokens: {
    input_uncached: 2.5,
    cache_read: 0.25,
    cache_write_5m: 3.125,
    cache_write_1h: 5,
    output_text: 10,
  },
});

const usage = normalizeUsage(response.usage);   // shape detected from the fields present
const charge = priceUsage(usage, rates);

usage.tiers;            // [{ tier: 'input_uncached', tokens: 2000, from: 'prompt_tokens (residual)' }, ...]
charge.nanodollars;     // 12000000n  (exact, one rounding, on the total)
formatUsd(charge.nanodollars);   // '$0.012000'
```

## The two payloads disagree about what the number means

Here is one call, 2000 fresh input tokens and 8000 served from cache, as two providers report it:

```json
{ "prompt_tokens": 10000, "prompt_tokens_details": { "cached_tokens": 8000 } }
{ "input_tokens": 2000,   "cache_read_input_tokens": 8000 }
```

In the first, the 8000 is already inside the 10000. In the second it is not. Both fields are present, both are integers, and nothing in either payload says which way round it is.

An adapter that computes `input * fullRate + cached * cacheRate` is right about the second payload and wrong about the first. At 2.50 per million full and 0.25 per million cached it prices the first call as 10000 full plus 8000 cached: 0.027 instead of 0.007. That is a 3.9x overcharge, and it is still a fraction of a cent, so it does not look like anything until the month closes 2x to 3x over. A fixture suite written against one provider agrees with itself perfectly the whole time.

The mirror image is just as easy. Subtract the cache fields from `input_tokens` on the second payload and the full rate tier goes to -6000 on any call with a warm cache.

## What this module does instead

**The basis is declared, per payload shape, and never inferred from a field name.** A shape says whether each component is `inclusive` (already counted inside the group's anchor field) or `exclusive` (outside it). `openai.responses.v1` and `anthropic.messages.v1` both report a field literally named `input_tokens`, with opposite bases, and both built-in shapes are in the box so the trap is concrete rather than theoretical.

**Detection refuses to guess.** A payload carrying no cache field at all matches no shape, and `normalizeUsage` throws rather than picking one. Such a payload prices identically under either basis today, which is exactly why guessing is dangerous: the guess is already wired in on the day that endpoint starts returning cache counts, and no code changes at the moment it becomes wrong. A payload that matches two shapes (a gateway that merged two providers' accounting) is refused for the same reason, with both bases named in the message.

**The split is checked before money touches it.** Three conservation legs run:

1. A subdivision must partition its parent exactly. Anthropic reports `cache_creation_input_tokens` and, when more than one lifetime is in play, a `cache_creation` object splitting it by TTL. Those parts are a partition, not an addition, so summing all three fields double charges every cache write. If the parts do not equal the parent, the payload is not priceable.
2. An inclusive component cannot exceed its anchor. This is what catches an exclusive payload read as inclusive: the residual goes negative, and a negative quantity has no price.
3. The tiers must re-sum to the total the provider reported independently. This is the only leg that catches the other direction. Reading an inclusive payload as exclusive produces no negative number anywhere, every type is right, and the bill is simply several times too large. `total_tokens` is what disagrees, and when the gap is exactly the size of one tier the error message says which one.

**A field nobody claimed is an error, not a shrug.** If a payload carries a nonzero number the shape neither reads nor explicitly ignores, pricing stops. An unclaimed number is either a quantity about to vanish from the bill or one already counted somewhere else, and nothing in the payload distinguishes those. A stray `cache_read_input_tokens` in an OpenAI payload is named as belonging to `anthropic.messages.v1`, along with what its basis means there. Fields that genuinely cost nothing are listed in the shape's `ignore` array with a written reason, which `explainShape()` prints so the reason can be argued with.

**Cache writes stay apart.** A 5 minute write at 1.25x the base rate and a 1 hour write at 2x arrive in the same field and collapse into one tier under the obvious mapping. Here they are separate tiers, and the collapse costs real money: 3000 tokens split 1000 and 2000 prices at 0.013125 correctly, or 0.009375 if both land on the short lifetime.

**Money is integer arithmetic.** Rates convert to whole nanodollars per million tokens, each line is computed exactly in bigint, and a single rounding happens on the total. Rounding each line to the cent and adding them is off by up to half a cent per line, which on a per-call charge of a fraction of a cent is not a rounding error, it is the whole number.

## Known limitations

**Without an independently reported total, only one direction of basis error is detectable.** Anthropic's Messages payload has no `total_tokens`. If a shape declared its cache fields inclusive and the cached count happened to be smaller than `input_tokens`, the residual would stay positive and the call would be undercharged with nothing to object. `usage.conservation.witnessChecked` reports whether that leg actually ran, and `normalizeUsage(payload, { requireWitness: true })` refuses payloads where it cannot.

**The tier vocabulary is fixed.** `TierKind` is a closed union. A provider that invents a new priceable quantity (a third cache lifetime, a distinct batch tier) needs a change here, not just a new shape. That is deliberate: an open string tier would let a typo become a silently unpriced quantity.

**Arrays are not scanned for unclaimed numbers.** The strict check walks nested objects only. A provider that reported per-message token counts as an array of numbers would not trip it.

**A cache write with no lifetime breakdown is billed as the short lifetime.** That is what the field means today when `cache_creation` is absent. If a provider ever defaults an unlabelled write to another lifetime, the mapping in `ANTHROPIC_MESSAGES_V1` is the line to change.

**Zero-valued unclaimed fields are reported, not refused.** They appear in `usage.dormantFields`. A zero cannot change a price, and refusing over one would reject calls that are perfectly priceable, but it does mean a new field is noticed only once it carries tokens.

**Nothing here talks to a provider or knows current prices.** Rate cards are yours to supply and yours to keep current. `auditRateCard(shape, card)` lists the tiers a shape can emit that your card has no rate for, so the gap is found at startup rather than on the first call that uses one.

## Command line

```bash
npx cache-tier-basis --rates rates.json calls.jsonl   # or pipe JSONL on stdin
```

Each line may be a bare usage object, a whole provider response with a `usage` field, or a wrapper with `response.usage` (those two locations are an assumption about how responses get logged; anything else is passed to `normalizeUsage` unchanged). One JSON result per record goes to stdout, a summary to stderr. Exit code 0 means every record normalized, 1 means at least one was refused (the row carries the error `code`), 2 means bad arguments, unreadable input, or a bad rate card. `--shape <id>` skips detection and `--require-witness` refuses records with no independent total. `--rates` is optional and no prices are built in. The same logic is exported as `runCli`, `extractUsage` and `parseRecords`.

## Test

```bash
npm install
npm test   # 106 tests: basis disagreement, conservation, cache lifetimes, malformed payloads, exact money
```

## License

MIT
