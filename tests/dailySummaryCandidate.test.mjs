import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTsCommonJs } from './helpers/loadTsCommonJs.mjs';

const { extractDailySummaryCandidate } = loadTsCommonJs('src/main/automation/dailySummaryCandidate.ts');
const message = (text, stopReason = 'stop') => ({ role: 'assistant', text, stopReason });

test('review contains only final text after complete thinking blocks', () => {
  assert.equal(extractDailySummaryCandidate([message('<thinking>private analysis</thinking>\n# Summary\n- Decision')]), '# Summary\n- Decision');
  assert.equal(extractDailySummaryCandidate([message('<think>analysis</think>Final')]), 'Final');
});

test('complete plain text is kept unchanged', () => {
  assert.equal(extractDailySummaryCandidate([message('# Summary\n- one\n- two')]), '# Summary\n- one\n- two');
});

for (const reason of ['length', 'error', 'aborted', 'toolUse', 'pending', undefined]) {
  test(`rejects unfinished output (${reason}) rather than offering it for review`, () => {
    assert.throws(() => extractDailySummaryCandidate([{ role: 'assistant', text: 'Partial result', stopReason: reason }]),
      error => error.code === (reason === 'length' ? 'output-limit' : 'incomplete'));
  });
}

for (const text of ['<thinking>analysis', '<thinking>analysis</thinking>', '</thinking>Final', '<think>unfinished</thinking>', '']) {
  test(`rejects missing final answer or malformed thinking: ${text}`, () => {
    assert.throws(() => extractDailySummaryCandidate([message(text)]), error => error.code === 'incomplete');
  });
}

test('never falls back to an earlier answer if the latest assistant failed or is blank', () => {
  assert.throws(() => extractDailySummaryCandidate([message('Previous answer'), message('', 'length')]), error => error.code === 'output-limit');
  assert.throws(() => extractDailySummaryCandidate([message('Previous answer'), message('')]), error => error.code === 'incomplete');
});

// 2026-10-19 现场：模型把工具调用当纯文本吐出，612 字的 markup 直接进了审核。
const leakedToolCalls = [
  'wwwwwwwwwww<tool_call><function=bash><parameter=command>cd /tmp && ls</parameter></function></tool_call>',
  '<tool_call>{"name":"read","arguments":{}}</tool_call>',
  '<function=read><parameter=path>/tmp/a.jsonl</parameter></function>',
  '<antml:invoke name="read"><parameter name="path">/tmp/a</parameter></antml:invoke>',
  '我先读文件<|tool_call|>{"name":"read"}',
];

for (const text of leakedToolCalls) {
  test(`rejects tool-call markup leaked into the body: ${text.slice(0, 28)}`, () => {
    assert.throws(() => extractDailySummaryCandidate([message(text)]), error => error.code === 'invalid-output');
  });
}

test('keeps normal summaries that merely mention functions or tools', () => {
  const body = '# 2026-10-19\n- 用 `function` 关键字重构了 read 工具调用链，<parameter> 只是文档里的示例。';
  assert.equal(extractDailySummaryCandidate([message(body)]), body);
});
