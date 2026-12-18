-- Fixed-window counters that hold across every server, for rare and costly
-- actions (event resends per account per hour). key is "<rule>:<subject>";
-- window_start is the start of the current window, in Unix milliseconds.
CREATE TABLE rate_windows (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
