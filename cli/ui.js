const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[38;2;198;112;96m",
  green: "\x1b[38;2;143;171;132m",
  yellow: "\x1b[38;2;214;148;102m",
  blue: "\x1b[38;2;149;158;165m",
  magenta: "\x1b[38;2;214;148;102m",
  cyan: "\x1b[38;2;208;213;210m",
  gray: "\x1b[38;2;107;118;124m",
};

function supportsColor(output) {
  return Boolean(output?.isTTY) && process.env.NO_COLOR !== "1";
}

function paint(output, text, ...styles) {
  if (!supportsColor(output) || styles.length === 0) {
    return text;
  }

  const prefix = styles.map((style) => ANSI[style] || "").join("");
  return `${prefix}${text}${ANSI.reset}`;
}

function badge(output, text, color = "cyan") {
  return paint(output, text, color);
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 1000) {
    return `${Math.max(0, Math.round(ms || 0))}ms`;
  }

  return `${(ms / 1000).toFixed(1)}s`;
}

function clearLine(output) {
  if (output?.isTTY) {
    output.write("\r\x1b[2K");
  }
}

function fitSingleLine(output, text, reservedWidth = 0) {
  const source = String(text || "");
  const columns = Number(output?.columns) || 0;
  if (!columns || columns < 12) {
    return source;
  }

  const maxWidth = Math.max(8, columns - Math.max(0, reservedWidth));
  if (source.length <= maxWidth) {
    return source;
  }

  if (maxWidth <= 3) {
    return ".".repeat(maxWidth);
  }
  return `${source.slice(0, maxWidth - 3)}...`;
}

function setCursorVisible(output, visible) {
  if (output?.isTTY) {
    output.write(visible ? "\x1b[?25h" : "\x1b[?25l");
  }
}

function divider(output, options = {}) {
  const char = options.char || "─";
  const maxWidth = Number(options.width) || 88;
  const width = Math.max(24, Math.min(output?.columns || maxWidth, maxWidth));
  return paint(output, char.repeat(width), options.color || "gray");
}

function createSpinner(output) {
  const frames = [".", "o", "O", "o"];
  let label = "";
  let frameIndex = 0;
  let timer = null;
  let active = false;
  let cursorHidden = false;

  function hideCursor() {
    if (!cursorHidden) {
      setCursorVisible(output, false);
      cursorHidden = true;
    }
  }

  function showCursor() {
    if (cursorHidden) {
      setCursorVisible(output, true);
      cursorHidden = false;
    }
  }

  function render() {
    if (!active) {
      return;
    }

    clearLine(output);
    const frame = frames[frameIndex % frames.length];
    frameIndex += 1;
    const fittedLabel = fitSingleLine(output, label, 4);
    output.write(`${paint(output, frame, "yellow")} ${fittedLabel}`);
  }

  return {
    start(nextLabel) {
      label = nextLabel;

      if (!output?.isTTY) {
        output.write(`${paint(output, label, "yellow")}\n`);
        return;
      }

      active = true;
      hideCursor();
      render();
      timer = setInterval(render, 140);
    },
    update(nextLabel) {
      label = nextLabel;
      if (active && output?.isTTY) {
        render();
      }
    },
    stop(message, color = "green") {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (active) {
        clearLine(output);
      }
      active = false;
      showCursor();
      output.write(`${paint(output, message, color)}\n`);
    },
    fail(message) {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (active) {
        clearLine(output);
      }
      active = false;
      showCursor();
      output.write(`${paint(output, message, "red")}\n`);
    },
    clear() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (active) {
        clearLine(output);
      }
      active = false;
      showCursor();
    },
  };
}

module.exports = {
  badge,
  clearLine,
  createSpinner,
  divider,
  formatDuration,
  paint,
};
