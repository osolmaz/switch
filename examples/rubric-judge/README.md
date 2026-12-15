# Rubric judge

The rubric-judge example is a harness on switch with one domain, `rubric-judge`. It grades a saved answer to a task
against the task's rubric. The model reads the answer and gathers what it needs from the task's documents one step at
a time. Then it answers two questions per rubric item: whether the answer meets it, and whether it misses or
contradicts any requirement. An item passes when both checks pass.

The texts that tell the model what the task is and how to judge it are in a judge file, with the questions and the
limits. The judge file is this domain's definition, so a variant of the judge is another file passed with `--judge`.
The texts of the steps, such as each choice's text, are in the code, and come with the domain's version. Three
domain-agnostic judge files come with the example:

- [`judges/general.json`](judges/general.json), the default, grades every rubric item in one pass with access to both
  the answer and the task's documents.
- [`judges/general-by-item.json`](judges/general-by-item.json) is the same judge with item scope (one pass per rubric
  item).
- [`judges/answer-only-by-item.json`](judges/answer-only-by-item.json) uses item scope with `"documents": false`,
  grading strictly from the request, the rubric, and the submitted answer files alone (never reading `documents/`).

A judge file's `scope` says what one pass of gathering and checks covers. With `rubric`, or no `scope`, one pass
gathers evidence for every rubric item and then checks them all in one request. With `item`, the harness runs each item
in its own parallel child session (`cases/<id>/sessions/<item>/`): each session starts from the answer opened afresh,
shows the model only its own item while it gathers, searches only that item's terms, and asks only that item's
questions. No request about an item then shows another item, so no verdict can depend on the other items or their
order. All child sessions share the `--concurrency` cap, roll their token usage into `run.json`, and replay from their
recorded traces under `sessions/`. The outcome, the scores and the labels are the same in both scopes. A fork from a
state of one scope under a judge of the other is not supported.

A judge file's `documents` flag (absent means `true`) controls whether `role: "document"` files from `documents/` are
visible to the judge. Setting `"documents": false` filters the case to `role: "answer"` files before building any
gathering choices or views, even when a pre-ingested case folder contains task documents.

### Item sub-checks, rules and chunking

A rubric item in `rubric.json` can optionally include atomic `checks` and a boolean `rule` (evaluated with switch's
`evaluateRule`):

```json
{
  "id": "C-011",
  "category": "substance",
  "text": "States June 16 in both memo.docx and workbook.xlsx.",
  "checks": [
    {
      "id": "memo",
      "files": ["memo.docx"],
      "instructions": "Does the memo state June 16 as the deadline?",
      "yes": "States June 16 as the deadline.",
      "no": "Omits the deadline or gives a different date."
    },
    {
      "id": "sheet",
      "files": ["workbook.xlsx"],
      "instructions": "Does the workbook show June 16 as the deadline?",
      "yes": "Shows June 16 as the deadline.",
      "no": "Omits the deadline or shows a different date."
    }
  ],
  "rule": { "all": ["memo", "sheet"] }
}
```

- **`checks`:** each check has `id`, `instructions`, `yes`, `no`, optional `files` (list of filenames or stems; a missing
  named file fails immediately with zero model calls), and optional `part` (`"text"` by default, `"comments"` for Word
  comments only, or `"formatting"` for extracted formatting metadata).
- **`rule`:** optional recursive switch `Rule` (`"id"`, `all`, `any`, `not`, `if`/`then`, `atLeast`). Omitting `rule`
  defaults to `all` over every check in the item.
- **`chunking` and `threshold` on the judge file:** when `chunking` (`{ "maxChars": ..., "overlapUnits"?: ... }`) is set
  on a judge file, text sub-checks group each scoped file's ingested units into chunks up to `maxChars` characters, run
  all chunks in parallel child sessions, and take the maximum probability across chunks (compared against `threshold`,
  default `0.5`). When `chunking` is omitted, text sub-checks run the full exploring judge loop over their scoped files.

The example uses switch only by its package name, `@osolmaz/switch`, as a project outside switch would. Its program
adds the [viewer](../../viewer/README.md)'s `view` and three commands of its own to switch's `run` and `replay`:
`ingest`, `score` and `compare`. The domain brings its own flag, `--judge <file>`, which `run` and `replay` take.

## Install

`pnpm install` at the repository root installs switch and this example, as the [main README](../../README.md#install)
says. `ingest` also calls three programs, which must be on the `PATH`. It calls each one only for the files that need
it:

- Poppler's `pdftoppm` renders every page of a PDF as an image.
- LibreOffice's `soffice` lays Word (`.docx`, `.doc`) and PowerPoint (`.pptx`) files out as pages, reads the text of
  old `.doc` files, and recalculates uncached `.xlsx` spreadsheet formulas.
- Netpbm decodes and scales images with `pngtopnm`, `jpegtopnm`, `giftopnm`, `pamscale` and `pnmtopng`.

On Debian or Ubuntu:

```bash
sudo apt install poppler-utils libreoffice-writer libreoffice-impress libreoffice-calc netpbm
```

`run` and the other commands read case folders that `ingest` already made, so they need none of these programs.

## Files and pages

`ingest` reads each file's text with a reader of its own format, and lays the file out as pages when it has pages:

| Format                | Text                                                                                                    | Pages                        |
| --------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------- |
| PDF                   | each page's text layer                                                                                  | the PDF's own                |
| Word `.docx`          | paragraphs, styles, tables, unified-diff tracked changes, footnotes/endnotes, headers/footers, comments | as LibreOffice lays them out |
| Word `.doc`           | LibreOffice's plain text                                                                                | as LibreOffice lays them out |
| PowerPoint `.pptx`    | each slide's text and speaker notes                                                                     | as LibreOffice lays them out |
| Excel `.xlsx`/`.xlsm` | rows (with lazy LibreOffice Calc recalculation of uncached formulas) and formula-error audit            | none                         |
| Email, Markdown, text | headers and body, lines (with Markdown structure summary in `formatting`)                               | none                         |
| PNG, JPEG, GIF, PPM   | none                                                                                                    | the image itself             |

Every page gets an image, with no side longer than 1,568 pixels, up to 300 pages a file; the case lists the pages past
the limit, and any it could not render, in the file's `warnings`. Each part of a file's text records the pages that
hold it: a PDF's part is its page, and an office file's parts are matched to the laid-out pages by the runs of words
they share. The case records the versions of `pdftoppm` and `soffice`, since a page's layout depends on them. A page
that LibreOffice lays out may break at another place than in the program that made the file.

A case folder of an older schema is refused; ingest its input folder again.

## The state machine

Each case is a state machine, in `src/index.ts`:

- The state is the evidence found so far, in order, the number of gathering steps, whether the model stopped
  gathering, and, after the checks, each check's probability of yes. Each piece of evidence has the key of the choice
  that found it, its source, its text, the pages that hold its text, and, for a look at an image, the image's file next
  to the case.
- The initial state holds the answer's files, read before the first pick: their text up to a budget, their image files
  and their Word formatting.
- While the model gathers evidence, the question function asks one pick. Its choice function joins seven types of
  choice, six of them each in a file of its own in [`src/choices/`](src/choices): read a file or a part of it, look
  at a page as an image, search a term from the rubric, count the answer's words, list a document's tracked changes,
  and compare the answer's Word file with the original. Each of these leaves out what the evidence already holds. The
  seventh is stop, with the judge file's stop text, which is always among the choices.
- A look shows a page as an image, so that the model sees what the text leaves out, such as the layout, a chart, a
  stamp or a signature. It is offered for image files, for pages without a text layer, such as scans, and for the
  pages whose text the evidence already holds: the answer's first, then the documents' of the latest evidence. At most
  six looks are offered in one state, and a run sees at most six images.
- The transition function of a pick adds the evidence of the picked choice, or ends the gathering at stop, and counts
  the step. When the count reaches the most gathering steps that the judge file allows, it ends the gathering too.
- Once the gathering has ended, or when nothing is left to gather but stop, the question function asks the judge's two
  questions about every rubric item in one step. Its transition keeps their probabilities, and then the question
  function asks nothing, so the run ends.
- The view function shows the request, the rubric, the files and what has been read of them, and the evidence, cut to
  fit the window. For the checks, it shows the request and the evidence with the judge's rules. It loads the images
  that the evidence names from the case folder.
- The outcome combines each item's two answers into its verdict, and counts the gathering steps.

The case, its search terms and its folder stay inside these functions.

## Grade cases

A case starts as an input folder that holds the request in `request.md` and the rubric in `rubric.json`
(`{"items": [{"id", "category", "text"}]}`), with the task's files under `documents/` and the answer's files under
`answer/`. `ingest` turns it into a case folder, which records each file's `format`, and `run` grades case folders with
a pi-ai classifier model. pi-ai finds the provider's key, for example `TYPESAFE_API_KEY` for `typesafe/jev-latest`, or
`--api-key-env` names the variable that holds it. The program is
[`src/main.ts`](src/main.ts). Run the commands from the repository root:

```bash
examples/rubric-judge/src/main.ts ingest input/case-1 cases/case-1
examples/rubric-judge/src/main.ts run cases/case-1 --out results --model typesafe/jev-latest
```

A run writes one folder. `run.json` records what ran, including the judge file as the run's definition, its hash and
the switch commit, and at the end the totals, with the cost. Each case keeps its outcome in `result.json`, with each
rubric item's probability of passing under `verdicts`, and a trace of every state. Its `requests.jsonl` keeps every decision request that switch passed to pi-ai, with each image by its label,
and its result. A stopped run goes on in the same folder; a judge file with another hash needs another folder.

## Measure a judge

To measure a judge, an eval set file names the case folders and the scheduled case ids. It also points to a labels
file in JSON Lines (`{"id", "items": [{"id", "pass"}]}`). `score` checks a run against the set's labels, overall and
by each rubric item's category. `compare` scores runs side by side on the cases that all of them judged:

```bash
examples/rubric-judge/src/main.ts run --set sets/quick.json --out results
examples/rubric-judge/src/main.ts run --set sets/quick.json --out results-by-item --judge examples/rubric-judge/judges/general-by-item.json
examples/rubric-judge/src/main.ts compare results results-by-item --set sets/quick.json
```

## Verdicts

The judge asks two bool questions about each rubric item: whether the answer meets the item, with probability $a$,
and whether it misses or contradicts any requirement, with probability $b$.
[Meets and misses](../../docs/2026-10-26-meets-and-misses.md) explains why it asks two. The item passes when it meets
the item and misses nothing, and `combine` in [`src/judge.ts`](src/judge.ts) gives that the probability

$$P(\text{pass}) = \min(a,\; 1 - b)$$

The model gives each of the two probabilities on its own, and says nothing about how the two relate. For any two
events, the probability that both are true is at most the smaller of their probabilities:

$$P(A \cap B) \le \min\big(P(A), P(B)\big)$$

The two sides are equal when the two checks agree as much as they can, so the minimum is the largest probability that
fits both answers. The product $a(1 - b)$ would assume that the two checks are independent, and they are not: both
read the same evidence about the same answer.

The verdict is pass when $P(\text{pass}) \ge 0.5$. With the minimum, that holds exactly when $a \ge 0.5$ and
$b \le 0.5$: the model says the answer meets the item, and says nothing is missed.

## Scores against labels

`score` in [`src/score/score.ts`](src/score/score.ts) compares the verdicts with reference labels. It counts the items
in four groups, by the judge's verdict and the label: $tp$ (both pass), $fp$ (the judge passes, the label fails),
$fn$ (the judge fails, the label passes) and $tn$ (both fail), with $n$ items in all. From these:

$$\text{accuracy} = \frac{tp + tn}{n}, \qquad \text{balanced accuracy} = \frac{1}{2}\left(\frac{tp}{tp + fn} + \frac{tn}{tn + fp}\right)$$

Accuracy alone can look good for a judge that passes everything, when most items pass. Cohen's kappa corrects for
this. It compares the accuracy with $p_e$, the accuracy that a judge would get by chance if it passed the same share
of items but at random:

$$p_e = \frac{(tp + fp)(tp + fn) + (fn + tn)(fp + tn)}{n^2}, \qquad \kappa = \frac{\text{accuracy} - p_e}{1 - p_e}$$

A kappa of 1 is full agreement and 0 is no better than chance. When 90% of the items pass, a judge that passes every
item has an accuracy of 0.9 and a kappa of 0.

The report adds three more numbers:

- Items right over all scheduled items, where every item of a case without verdicts counts as wrong.
- Whole answers right: the judge's verdict on an answer is pass when every item passes, compared with the same for
  the labels.
- Accuracy by each rubric item's category, which `score` reads from the case folders.

## Replay a case

`replay` runs a case again from its trace, with the judge file that `--judge` names, or the default judge. Give it the
judge file that the run used, which the run's `run.json` records as its definition; the replay's trace notes it when
the hashes differ. With `--fork <steps>` it takes the
state after that many recorded steps and lets the model go on from there.
[docs/DOMAINS.md](../../docs/DOMAINS.md#replay) says how a replay repeats a case.

## Check

`pnpm check` in this folder runs the example's own format, lint, typecheck, tests with the 85% coverage gate and DRY
scan. `pnpm check` at the repository root runs it too.
