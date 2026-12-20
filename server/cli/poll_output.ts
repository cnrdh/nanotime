/** Keep idle dots on one line, then separate the next status or error. */
export const createPollOutput = (
  writeLine: (line: string) => void = line => console.log(line),
  write: (text: string) => void = text => { process.stdout.write(text); },
) => {
  let dots = false;
  const breakLine = () => {
    if (dots) write("\n");
    dots = false;
  };
  return {
    dot: () => { write("."); dots = true; },
    breakLine,
    log: (line: string) => { breakLine(); writeLine(line); },
    error: (line: string) => { breakLine(); console.error(line); },
  };
};
