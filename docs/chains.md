# Chains

Scope: rendering only. The command, its execution and the output the model sees are untouched.
The cell reads the command text and the output text, as every kind does.

## What a chain is

A plain Bash command of two or more real steps, such as
`sed -n 1,40p a.ts; echo ===; rg -n foo src | head`. A step is a pipeline between top-level
`;`, `&&`, `||` or newlines. `echo`, `printf`, `sleep`, `true` and `:` steps are asides, not steps.
A command that has a kind of its own (a Git chain, a Search chain) is never a chain.

In 35,756 unique commands from past sessions, 16,910 plain Bash cells were chains.

The cell stays titled `Bash`, with a dim step count: `Bash · 3 steps`. Each step gets the
kind its own command has, which names its row.

## Banners

The output carries no step boundaries in general. One case gives them: an agent's banners.
The output splits at banners when all of these hold:

1. An `echo` or `printf` sits in every gap between two real steps.
2. Each of those prints literal text: no `$`, no backtick, no escape, no printf format.
3. Each banner text appears as a whole output line, in order, exactly once.

While the command runs, a prefix of the banners may have arrived. The split then stops at the
last step reached, which is the active one.

## Running: the stage

While the command runs, the stage takes only the rows the output fills, up to 5:

```
▌ $ Bash · 4 steps                                           ⠋ 2.1s
▌ $ sed -n 1,40p a.ts; echo ===; rg -n foo src | head; …
▌   ✓ Read  ⌕ Search  · Test  · List
▌   ⌕ Search  "foo" in src                                     2/4
▌     │ src/a.ts:12: const foo = …
▌     │ src/b.ts:4:  foo()
▌
▌
```

- One progress row names every step. Done steps are ticked, the active step is bright, and
  pending steps are dim.
- A stage of up to 5 rows plays the active step: its name, then its last lines.
- Without banners, no step can be marked: the cell draws no progress row, and the stage is the
  output's last lines.
- A command that has printed nothing claims no stage rows, so a silent command takes only its
  header and its command rows.
- Only the shown lines are styled, so a highlighter never runs over the whole output on each
  100 ms update.

## Finished: the step rows

```
▌ $ Bash · 3 steps                                           ✘ exit 1 · 4.2s
▌ $ sed -n 1,40p a.ts; echo ===; rg -n foo src | head; npm test
▌ ▸ Read    src/a.ts :40-80                                    41 lines
▌ ▸ Search  "foo" in src  ===                                  3 matches
▌ ▾ Test    npm test  ---                                      12 lines
▌     │ ✗ cell: draws the header
▌     │ 1 failed, 124 passed
```

- One row per step, at most 6, then `+ N steps`.
- With banners, each row opens to its own slice, styled by its kind. The last step is open.
- Without banners, the rows do not open, and the output's tail sits under them.
- The exit code stays on the header. No row claims one, since one exit code covers the chain.
- ctrl+o draws the whole command and output, as for any plain Bash cell.

## Height

A cell grows the moment its render does, so arriving output is never held back. A shrink waits
for the beat: the drawn height falls at most once per 700 ms. A shrink within a beat is held
back: the cell pads with blank rows, and one timer redraws it when the beat ends. Reader actions
(ctrl+o, a click) apply at once.

The fold layout the stage replaced changed a cell's height 6 to 22 times per cell.

## Performance

Measured on this machine, single process:

| Cost | Time |
|---|---|
| Parse a chain and find each step's kind | 0.02 ms typical, 2.5 ms worst |
| Render a 2,000-line plain cell | 1.1–1.5 ms |
| pi's `highlightCode`, 2,000 lines of TypeScript | 33 ms |
| pi's `highlightCode`, 60 lines | 0.9 ms |

So the stage styles only its own lines, and a finished chain styles each slice once.

The mockup is `/tmp/bc/mock/index.html`, built by `/tmp/bc/mock/gen.mjs`.
