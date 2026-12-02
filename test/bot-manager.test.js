const assert = require('node:assert/strict');
const { test } = require('node:test');
const BotManager = require('../bot-manager');

function getTokens() {
    return Object.create(BotManager.prototype).loadTokens();
}

test('limits comma-separated bot tokens to 15', () => {
    const previous = process.env.BOT_TOKENS;
    process.env.BOT_TOKENS = Array.from({ length: 30 }, (_, i) => `token-${i}`).join(',');
    try {
        assert.deepEqual(getTokens(), Array.from({ length: 15 }, (_, i) => `token-${i}`));
    } finally {
        if (previous === undefined) delete process.env.BOT_TOKENS;
        else process.env.BOT_TOKENS = previous;
    }
});

test('limits numbered bot tokens to 15', () => {
    const previousList = process.env.BOT_TOKENS;
    const previousTokens = Array.from({ length: 30 }, (_, i) => process.env[`BOT_TOKEN_${i}`]);
    delete process.env.BOT_TOKENS;
    for (let i = 0; i < 30; i++) process.env[`BOT_TOKEN_${i}`] = `token-${i}`;
    try {
        assert.deepEqual(getTokens(), Array.from({ length: 15 }, (_, i) => `token-${i}`));
    } finally {
        if (previousList === undefined) delete process.env.BOT_TOKENS;
        else process.env.BOT_TOKENS = previousList;
        for (let i = 0; i < 30; i++) {
            if (previousTokens[i] === undefined) delete process.env[`BOT_TOKEN_${i}`];
            else process.env[`BOT_TOKEN_${i}`] = previousTokens[i];
        }
    }
});
