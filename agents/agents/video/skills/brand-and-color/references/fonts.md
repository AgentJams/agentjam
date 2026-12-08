# The studio's fonts

These are the only families a shot can use (`vid fonts` prints the list). They are installed in the sandbox, and nothing else can be fetched. When the requester names a font that isn't here, `tokens.css` starts with a studio default in its place and `brief.json` keeps the name they asked for. Choose the family here that is closest to it, and say so in `notes.md`.

## Display: for headlines

| Family | Character | Weights |
| --- | --- | --- |
| Anton | Tall, condensed, loud. Posters and punchy social video | one |
| Bebas Neue | Condensed capitals only. Clean and sporty | one |
| League Gothic | Very condensed, classic newspaper headline | one |
| Archivo Black | Wide and heavy. Confident and modern | one |
| Big Shoulders Display | Condensed, industrial | 100 to 900 |
| Oswald | Condensed, neutral, works at any size | 200 to 700 |
| Unbounded | Wide, rounded, futuristic. Tech and crypto | 200 to 900 |
| Syne | Quirky, wide at heavy weights. Creative and art | 400 to 800 |
| Bricolage Grotesque | Characterful grotesque. Friendly and editorial | 200 to 800 |
| DM Serif Display | High-contrast serif. Elegant | one |
| Instrument Serif | Refined, condensed serif. Premium and editorial | one |
| Playfair Display | Classic high-contrast serif. Luxury and tradition | 400 to 900 |
| Fraunces | Soft, warm serif with personality | 100 to 900 |
| Permanent Marker | Marker handwriting. Casual annotations | one |
| Caveat | Pen handwriting. Notes and asides | 400 to 700 |

Condensed faces fit long titles at a large size. Wide faces suit one or two words.

## Body: for everything else

| Family | Character | Weights |
| --- | --- | --- |
| Inter | Neutral, very readable. The safe default | 100 to 900 |
| Geist | Crisp and technical | 100 to 900 |
| Manrope | Modern, slightly geometric | 200 to 800 |
| DM Sans | Friendly geometric | 100 to 1000 |
| Figtree | Clean and warm | 300 to 900 |
| Plus Jakarta Sans | Contemporary, a little rounded | 200 to 800 |
| Instrument Sans | Refined and narrow | 400 to 700 |
| Outfit | Geometric and open | 100 to 900 |
| Sora | Geometric, techy | 100 to 800 |
| Space Grotesk | Quirky grotesque. Tech and start-ups | 300 to 700 |
| Montserrat | Geometric, wide. Popular and familiar | 100 to 900 |
| Poppins | Geometric, round | 400 to 800 |
| Nunito | Rounded and soft. Friendly, for children and education | 200 to 1000 |
| Roboto, Open Sans, Lato | Plain and familiar | wide ranges |
| Lora, EB Garamond | Serifs for reading. Literary and calm | 400 to 700/800 |

Most of these also work as a display font at a heavy weight: Inter 800, Montserrat 800 and Sora 700 make strong headlines.

## Mono: for code, data and labels

JetBrains Mono, Source Code Pro, IBM Plex Mono, Space Mono. Use for code, terminal text, timestamps and small technical labels.

## Pairs

| Feel | Display | Body |
| --- | --- | --- |
| Bold, social, energetic | Anton or Bebas Neue | Inter |
| Modern tech | Archivo Black or Unbounded | Geist or Manrope |
| Clean start-up | Sora or Plus Jakarta Sans (heavy) | the same family, regular |
| Premium, editorial | Instrument Serif or Playfair Display | Instrument Sans or Inter |
| Warm, human | Fraunces or Bricolage Grotesque | DM Sans or Figtree |
| Corporate, clear | Montserrat (bold) | Inter or Open Sans |
| Playful, friendly | Syne or Nunito (heavy) | Nunito |
| Developer | Space Grotesk | JetBrains Mono for labels, Inter for text |
| Hand-made, explainer | Permanent Marker or Caveat | Nunito or DM Sans |

One family in two weights is always a sound pair. Two different display fonts never are.

## Setting them

```css
--font-display: "Archivo Black";
--font-body: "Inter";
```

- Names are exact, in quotes, as `vid fonts` prints them.
- In a page, use `font-family: var(--font-display)`, and set `font-weight` to a weight the family has.
- Bebas Neue and League Gothic are best in capitals. Serif displays want sentence case.
- Numbers that change (counters) need `font-variant-numeric: tabular-nums`.
