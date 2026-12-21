# dynamic-bash-cell

A pi extension that draws the `bash` tool cell by what the command does, and runs the shell code
blocks the transcript shows. It is built on [neo-pi](https://github.com/EJX537/neo-pi) and needs
pi's fullscreen mode.

It changes only how a cell looks. The command, its execution and the output the model sees are
untouched.

- **Kinds:** a search, a git command, a file read or a check gets its own title, glyph and
  outline, from the command text and its output.
- **Chains:** a command of several steps shows one row per step. See
  [`docs/chains.md`](docs/chains.md).
- **Risk flag:** a red or amber mark on commands that destroy data or need care. It only colours
  the cell and never blocks a command. The rules live in `risk.json`.
- **Run:** a shell code block gets a `run` action and the `r` key through neo-pi.

## Install

```sh
pi install npm:neo-pi
pi install git:github.com/EJX537/dynamic-bash-cell
```

## License

MIT
