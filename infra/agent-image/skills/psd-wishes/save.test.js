'use strict';

const { describe, expect, it } = require('bun:test');
const { readWish } = require('./save');

describe('psd-wishes save', () => {
  it('sends the wish and what the agent found', () => {
    expect(readWish(['--wish', ' See my sub coverage '])).toEqual({
      wish: 'See my sub coverage',
      alreadyPossible: false,
    });
    expect(
      readWish(['--wish', 'Make charts', '--already-possible', '--note', 'chat-chart']),
    ).toEqual({ wish: 'Make charts', alreadyPossible: true, note: 'chat-chart' });
  });

  it('refuses a missing wish and unknown flags', () => {
    expect(() => readWish([])).toThrow('--wish is required');
    expect(() => readWish(['--wish', ' '])).toThrow('--wish is required');
    expect(() => readWish(['--wish', 'x', '--user', 'someone'])).toThrow();
  });
});
