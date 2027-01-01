import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalizeInboundMessage,
  collectCardText,
  contentVersion,
  describeFeishuMessage,
  extractExplicitMentionIds,
  extractMessageAttachments,
  isSupportedMessageType,
  normalizeMention,
  parseFeishuContent,
  parseInteractive,
  renderMentionText,
  stripMentionAndPlaceholderText,
  vEmpty,
} from '../src/host/feishu-content.js';
import {
  isBotMessageTrigger,
  normalizeMessageEvent,
} from '../src/host/event-normalizer.js';
import { normalizeHistoryMessage } from '../src/host/feishu-history.js';
import {
  buildAuthorization,
  isAdminBatchTriggered,
  isAdminTriggered,
  isTrustedHumanBatch,
  isTrustedHumanSender,
} from '../src/host/interaction-auth.js';

function eventPayload(message, sender = {}) {
  return {
    event_id: 'evt_card',
    sender: {
      sender_id: { open_id: 'ou_alice' },
      sender_type: 'user',
      sender_name: 'Alice',
      ...sender,
    },
    message: {
      message_id: 'feishu:om_card',
      chat_id: 'feishu:oc_group1',
      chat_type: 'group',
      message_type: 'interactive',
      content: '{}',
      create_time: '1700000000000',
      ...message,
    },
  };
}

function historyItem(message, sender = {}) {
  return {
    message_id: 'feishu:om_card',
    chat_id: 'feishu:oc_group1',
    msg_type: 'interactive',
    body: { content: '{}' },
    create_time: '1700000000000',
    sender: { id: { open_id: 'ou_alice' }, sender_type: 'user', ...sender },
    ...message,
  };
}

test('interactive parsing handles the default conversion structure', () => {
  const card = {
    title: '发布提醒',
    elements: [
      [
        { tag: 'text', text: '请查看 ' },
        { tag: 'a', text: '文档', href: 'https://example.com/doc' },
        { tag: 'at', user_id: 'ou_bot', user_name: '小同' },
      ],
      [
        { tag: 'button', text: '确认', url: 'https://example.com/confirm' },
        { tag: 'img', image_key: 'img_1' },
        { tag: 'hr' },
      ],
      [{ tag: 'note', elements: [{ tag: 'text', text: '备注' }] }],
    ],
  };
  const parsed = parseFeishuContent('interactive', JSON.stringify(card));
  assert.equal(parsed.text, '发布提醒\n请查看 文档@ou_bot\n确认[图片]\n备注');
  assert.deepEqual(parsed.attachments, []);
  assert.equal(isSupportedMessageType('interactive'), true);
  assert.deepEqual(extractMessageAttachments({ msgType: 'interactive', rawContent: JSON.stringify(card) }), []);
});

test('interactive parsing handles Card 2.0 containers and whitelists readable fields', () => {
  const card = {
    schema: '2.0',
    config: { style: { color: 'red' }, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: '周报' },
      subtitle: { tag: 'plain_text', content: '第 1 期' },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: '请看 [文档](https://secret.example/doc) ![图](img_secret_key) <at user_id="ou_bot">小同</at>\n```\n<at user_id="ou_code">假</at>\n```',
        },
        { tag: 'div', text: { tag: 'plain_text', content: '正文段落' } },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '打开' },
          url: 'https://secret.example/open',
          value: { hidden: 'value_secret' },
        },
        {
          tag: 'column_set',
          columns: [
            { elements: [{ tag: 'markdown', content: '左栏' }] },
            { elements: [{ tag: 'markdown', content: '右栏' }] },
          ],
        },
        {
          tag: 'form',
          name: 'form_secret',
          elements: [{
            tag: 'input',
            name: 'field_secret',
            placeholder: { tag: 'plain_text', content: '请输入内容' },
          }],
        },
        {
          tag: 'table',
          columns: [{ name: 'col_secret', display_name: '列名' }],
          rows: [{ cells: [{ tag: 'text', text: '单元格A' }, { tag: 'text', text: '单元格B' }] }],
        },
      ],
    },
  };
  const parsed = parseInteractive(JSON.stringify(card));
  assert.deepEqual(parsed.attachments, []);
  for (const expected of [
    '周报', '第 1 期', '请看 文档 [图片] @ou_bot', '正文段落', '打开',
    '左栏', '右栏', '请输入内容', '单元格A', '单元格B',
  ]) {
    assert.equal(parsed.text.includes(expected), true, `缺少可读文本：${expected}\n${parsed.text}`);
  }
  for (const forbidden of [
    'secret.example', 'img_secret_key', 'value_secret', 'form_secret',
    'field_secret', 'col_secret', 'display_name', 'color',
  ]) {
    assert.equal(parsed.text.includes(forbidden), false, `不应收集：${forbidden}`);
  }
  assert.equal(collectCardText(card), parsed.text);
});

test('interactive parsing handles Card 1.0 containers and keeps card images out of attachments', () => {
  const card = {
    header: {
      title: { tag: 'plain_text', content: '标题1' },
      subtitle: { tag: 'plain_text', content: '副标题' },
    },
    elements: [
      {
        tag: 'div',
        text: { tag: 'lark_md', content: '**加粗** [链接](https://example.com/x)' },
        fields: [
          { is_short: true, text: { tag: 'lark_md', content: '字段一' } },
          { is_short: true, text: { tag: 'plain_text', content: '字段二' } },
        ],
      },
      { tag: 'markdown', content: '<at id="ou_other">张三</at> 请看' },
      {
        tag: 'note',
        elements: [
          { tag: 'plain_text', content: '备注一' },
          { tag: 'img', image_key: 'img_note' },
        ],
      },
      {
        tag: 'action',
        actions: [{ tag: 'button', text: { tag: 'plain_text', content: '按钮一' }, url: 'https://example.com/btn' }],
      },
      { tag: 'img', img_key: 'img_top', alt: { tag: 'plain_text', content: 'alt_secret' } },
    ],
  };
  const parsed = parseFeishuContent('interactive', JSON.stringify(card));
  assert.deepEqual(parsed.attachments, []);
  for (const expected of [
    '标题1', '副标题', '**加粗** 链接', '字段一', '字段二',
    '@ou_other 请看', '备注一', '[图片]', '按钮一',
  ]) {
    assert.equal(parsed.text.includes(expected), true, `缺少可读文本：${expected}\n${parsed.text}`);
  }
  for (const forbidden of ['https://example.com/x', 'https://example.com/btn', 'alt_secret', 'img_top']) {
    assert.equal(parsed.text.includes(forbidden), false, `不应收集：${forbidden}`);
  }
});

test('empty cards and placeholder-only cards are not readable content', () => {
  assert.deepEqual(parseInteractive('{}'), { text: '', attachments: [] });
  assert.equal(parseInteractive(JSON.stringify({
    type: 'card',
    data: { header: { title: { tag: 'plain_text', content: '包装卡片' } }, elements: [] },
  })).text, '包装卡片');
  assert.equal(parseInteractive(JSON.stringify({ type: 'card', data: { card_id: 'card_ref' } })).text, '');
  assert.equal(describeFeishuMessage({ msgType: 'interactive', contentText: null, rawContent: '{}' }), '[卡片消息]');
  const imageCard = { elements: [[{ tag: 'img', image_key: 'img_only' }]] };
  const parsed = parseFeishuContent('interactive', JSON.stringify(imageCard));
  assert.equal(parsed.text, '[图片]');
  assert.deepEqual(parsed.attachments, []);
  const empty = canonicalizeInboundMessage({ msgType: 'interactive', rawContent: '{}' });
  assert.equal(empty.contentText, null);
  assert.equal(empty.contentVersion, vEmpty);
  assert.equal(describeFeishuMessage(empty), '[卡片消息]');
  const image = canonicalizeInboundMessage({ msgType: 'interactive', rawContent: JSON.stringify(imageCard) });
  assert.equal(image.contentText, null);
  assert.equal(image.contentVersion, vEmpty);
  assert.equal(describeFeishuMessage(image), '[图片]');
  assert.equal(contentVersion({ msgType: 'text', rawContent: JSON.stringify({ text: '   ' }) }), vEmpty);
  assert.equal(contentVersion({ msgType: 'text', contentText: '[卡片消息]' }), vEmpty);
});

test('markdown normalization and code masking keep code tokens out of mentions and rendering', () => {
  const card = {
    schema: '2.0',
    body: {
      elements: [{
        tag: 'markdown',
        content: '前 <at user_id="ou_bot">小同</at>\n```\n<at user_id="ou_code">代码</at>\n```\n行内 `<at id="ou_inline">` 结束',
      }],
    },
  };
  const raw = JSON.stringify(card);
  const parsed = parseInteractive(raw);
  assert.equal(parsed.text.includes('前 @ou_bot'), true);
  assert.equal(parsed.text.includes('<at user_id="ou_code">代码</at>'), true);
  assert.equal(parsed.text.includes('`<at id="ou_inline">`'), true);
  assert.deepEqual(extractExplicitMentionIds('interactive', raw), ['ou_bot']);
  const rendered = renderMentionText(
    parsed.text,
    [{ id: 'ou_bot', name: '小同' }, { id: 'ou_code', name: '代码' }],
    new Set(['ou_bot']),
  );
  assert.equal(rendered.includes('@小同（本同事）'), true);
  assert.equal(rendered.includes('@ou_code（其他人）'), false);
  assert.equal(rendered.includes('<at user_id="ou_code">代码</at>'), true);
  assert.equal(rendered.includes('（本同事）`'), false);
  const strippedCode = stripMentionAndPlaceholderText('`<at user_id="ou_bot">` 你好', [{ id: 'ou_bot', name: '小同' }], new Set(['ou_bot']));
  assert.equal(strippedCode.includes('<at user_id="ou_bot">'), true);
  assert.equal(strippedCode.includes('你好'), true);
});

test('extractExplicitMentionIds scans raw card at tags and markdown content with limits', () => {
  assert.deepEqual(extractExplicitMentionIds('text', '{}'), []);
  assert.deepEqual(extractExplicitMentionIds('interactive', '{broken'), []);
  const card = {
    elements: [
      [
        { tag: 'at', user_id: 'ou_a' },
        { tag: 'at', id: { open_id: 'cli_b' } },
        { tag: 'at', user_id: 'all' },
        { tag: 'at', user_id: '@_all' },
        { tag: 'at', user_id: '@所有人' },
        { tag: 'at', user_id: '' },
        { tag: 'at', user_id: 'not_id' },
      ],
      [{
        tag: 'markdown',
        content: [
          '<at user_id="on_c">C</at>',
          "<at id='ou_d'/>",
          '<at id=cli_e>',
          '<at user_id="all">所有人</at>',
          '```',
          '<at user_id="ou_code">代码</at>',
          '```',
          '`<at user_id="ou_inline">`',
        ].join('\n'),
      }],
    ],
  };
  assert.deepEqual(extractExplicitMentionIds('interactive', JSON.stringify(card)), ['ou_a', 'cli_b', 'on_c', 'ou_d', 'cli_e']);
  const many = Array.from({ length: 25 }, (_, index) => `<at user_id="ou_${index}"></at>`).join(' ');
  assert.equal(extractExplicitMentionIds('interactive', JSON.stringify({ elements: [[{ tag: 'markdown', content: many }]] })).length, 20);
  const late = `${'a'.repeat(6000)}<at user_id="ou_late"></at>`;
  assert.deepEqual(extractExplicitMentionIds('interactive', JSON.stringify({ elements: [[{ tag: 'markdown', content: late }]] })), []);
});

test('strip and render mention helpers share structured tokens, known names and code masking', () => {
  const mentions = [
    { id: 'ou_bot', key: '@_user_1', name: '小同' },
    { id: 'ou_other', key: '@_user_2', name: '张三' },
  ];
  const selfIds = new Set(['ou_bot']);
  assert.equal(stripMentionAndPlaceholderText('@_user_1 帮我看一下', mentions, selfIds), '帮我看一下');
  assert.equal(stripMentionAndPlaceholderText('@小同帮我看一下', mentions, selfIds), '帮我看一下');
  assert.equal(stripMentionAndPlaceholderText('@张三 你好', mentions, selfIds), '你好');
  assert.equal(stripMentionAndPlaceholderText('@小助手帮我看一下', mentions, selfIds), '@小助手帮我看一下');
  assert.equal(stripMentionAndPlaceholderText('联系 alice@example.com', mentions, selfIds), '联系 alice@example.com');
  assert.equal(stripMentionAndPlaceholderText('联系 alice@ou_company.com', mentions, selfIds), '联系 alice@ou_company.com');
  assert.equal(stripMentionAndPlaceholderText('@ou_bot 你好', mentions, selfIds), '你好');
  assert.equal(stripMentionAndPlaceholderText('@cli_abc 你好', mentions, selfIds), '你好');
  assert.equal(stripMentionAndPlaceholderText('<at user_id="ou_bot">小同</at> 你好', mentions, selfIds), '你好');
  assert.equal(stripMentionAndPlaceholderText("<at id='ou_other'/>你好", mentions, selfIds), '你好');
  assert.equal(stripMentionAndPlaceholderText('@all [图片]', mentions, selfIds), '');
  assert.equal(stripMentionAndPlaceholderText('[卡片消息]', mentions, selfIds), '');
  assert.equal(stripMentionAndPlaceholderText('[文件：a.pdf]', mentions, selfIds), '');
  assert.equal(stripMentionAndPlaceholderText('@_user_1   ', mentions, selfIds), '');
  assert.equal(stripMentionAndPlaceholderText('@_user_2', mentions, selfIds), '');

  assert.equal(renderMentionText('@_user_1 看下', mentions, selfIds), '@小同（本同事） 看下');
  assert.equal(renderMentionText('@_user_2 看下', mentions, selfIds), '@张三（其他人） 看下');
  assert.equal(renderMentionText('@ou_bot 看下', mentions, selfIds), '@小同（本同事） 看下');
  assert.equal(renderMentionText('@ou_other 看下', mentions, selfIds), '@张三（其他人） 看下');
  assert.equal(renderMentionText('@ou_unknown 看下', mentions, selfIds), '@ou_unknown 看下');
  assert.equal(renderMentionText('<at user_id="ou_bot">小同</at> 看下', mentions, selfIds), '@小同（本同事） 看下');
  assert.equal(renderMentionText("<at id='ou_other'/> 看下", mentions, selfIds), '@张三（其他人） 看下');
  assert.equal(renderMentionText('@小同帮我看一下', mentions, selfIds), '@小同（本同事）帮我看一下');
  assert.equal(renderMentionText('@小助手帮我看一下', mentions, selfIds), '@小助手帮我看一下');
  assert.equal(renderMentionText('alice@example.com', mentions, selfIds), 'alice@example.com');
  assert.equal(renderMentionText('`<at user_id="ou_bot">`', mentions, selfIds), '`<at user_id="ou_bot">`');
  assert.equal(renderMentionText('```\n<at user_id="ou_bot">小同</at>\n```', mentions, selfIds), '```\n<at user_id="ou_bot">小同</at>\n```');
  const noKeyMentions = [{ id: 'ou_bot', name: '小同' }, { id: 'ou_other', name: '张三' }];
  assert.equal(renderMentionText('@ou_bot @小同', noKeyMentions, selfIds), '@小同（本同事） @小同（本同事）');
  assert.equal(renderMentionText('@ou_bot', [{ id: 'ou_bot', name: '小同' }], new Set()), '@小同');
});

test('canonicalization and contentVersion agree across event, history and explicit card mentions', () => {
  const rawContent = JSON.stringify({
    schema: '2.0',
    body: {
      elements: [{
        tag: 'markdown',
        content: '请看 <at user_id="ou_bot">小同</at>\n```\n<at user_id="ou_code">假</at>\n```',
      }],
    },
  });
  const event = normalizeMessageEvent(eventPayload({
    content: rawContent,
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小同' },
      { key: '@_all', id: 'all', name: '所有人' },
    ],
  }), { botOpenId: 'ou_bot', appId: 'cli_bot' });
  const history = normalizeHistoryMessage(historyItem({
    body: { content: rawContent },
    mentions: [{ key: '@_user_1', id: 'ou_bot', id_type: 'open_id', name: '小同' }],
  }), 'feishu:oc_group1', { botOpenId: 'ou_bot', appId: 'cli_bot' });
  assert.equal(event.contentText, history.contentText);
  assert.deepEqual(event.mentions.map((item) => item.id), history.mentions.map((item) => item.id));
  assert.equal(event.mentionedAccount, true);
  assert.equal(history.mentionedAccount, true);
  assert.equal(event.contentVersion, history.contentVersion);
  assert.equal(contentVersion(event), event.contentVersion);
  assert.equal(contentVersion(history), history.contentVersion);
  assert.equal(canonicalizeInboundMessage(event, { botOpenId: 'ou_bot', appId: 'cli_bot' }).contentVersion, event.contentVersion);

  const explicitOnly = canonicalizeInboundMessage({
    msgType: 'interactive',
    rawContent: JSON.stringify({ elements: [[{ tag: 'at', user_id: 'ou_bot' }]] }),
  }, { botOpenId: 'ou_bot' });
  assert.deepEqual(explicitOnly.mentions, [{ id: 'ou_bot' }]);
  assert.equal(explicitOnly.mentionedAccount, true);
  assert.equal(explicitOnly.contentText, '@ou_bot');
  assert.equal(explicitOnly.contentVersion, contentVersion(explicitOnly));
  assert.notEqual(explicitOnly.contentVersion, vEmpty);
});

test('contentVersion ignores styling and raw structure but changes with mention union', () => {
  const base = {
    schema: '2.0',
    config: { style: { color: 'red' } },
    body: {
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: '同一段文字' } },
        { tag: 'button', text: { tag: 'plain_text', content: '按钮' }, url: 'https://a.example/1' },
      ],
    },
  };
  const styled = {
    schema: '2.0',
    config: { style: { color: 'blue' } },
    body: {
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: '同一段文字' } },
        { tag: 'button', text: { tag: 'plain_text', content: '按钮' }, url: 'https://b.example/2', value: { changed: true } },
      ],
    },
  };
  const a = canonicalizeInboundMessage({ msgType: 'interactive', rawContent: JSON.stringify(base) });
  const b = canonicalizeInboundMessage({ msgType: 'interactive', rawContent: JSON.stringify(styled) });
  assert.equal(a.contentText, '同一段文字\n按钮');
  assert.equal(b.contentText, a.contentText);
  assert.equal(a.contentVersion, b.contentVersion);
  const withMention = canonicalizeInboundMessage({
    msgType: 'interactive',
    rawContent: JSON.stringify(base),
    mentions: [{ id: 'ou_extra', key: '@_user_1', name: '额外' }],
  });
  assert.equal(withMention.contentVersion === a.contentVersion, false);
  const withExplicit = canonicalizeInboundMessage({
    msgType: 'interactive',
    rawContent: JSON.stringify({ ...base, body: { elements: [...base.body.elements, { tag: 'markdown', content: '<at user_id="ou_new"></at>' }] } }),
  });
  assert.notEqual(withExplicit.contentVersion, a.contentVersion);
  const mixed = canonicalizeInboundMessage({ msgType: 'text', rawContent: JSON.stringify({ text: '看下 [图片]' }) });
  assert.equal(mixed.contentText, '看下 [图片]');
  assert.notEqual(mixed.contentVersion, vEmpty);
  const cleared = canonicalizeInboundMessage({ ...a, sourceReadable: false, contentText: a.contentText });
  assert.equal(cleared.contentText, null);
  assert.equal(cleared.contentVersion, vEmpty);
  assert.equal(describeFeishuMessage(cleared), '[卡片消息]');
});

test('history normalization defaults missing sender_type to unknown and keeps explicit identities', () => {
  const missing = normalizeHistoryMessage({
    message_id: 'feishu:om_missing',
    chat_id: 'feishu:oc_group1',
    msg_type: 'text',
    body: { content: JSON.stringify({ text: '历史消息' }) },
    create_time: '1700000000000',
    sender: { id: { open_id: 'ou_old' } },
  }, 'feishu:oc_group1');
  assert.equal(missing.senderType, 'unknown');
  assert.equal(missing.senderId, 'ou_old');
  assert.equal(missing.contentText, '历史消息');
  assert.match(missing.contentVersion, /^[0-9a-f]{12}$/);
  const explicit = normalizeHistoryMessage({
    message_id: 'feishu:om_app',
    chat_id: 'feishu:oc_group1',
    msg_type: 'text',
    body: { content: JSON.stringify({ text: '机器人消息' }) },
    create_time: '1700000000000',
    sender: { id: 'ou_bot', sender_type: ' APP ' },
  }, 'feishu:oc_group1');
  assert.equal(explicit.senderType, 'app');
  assert.equal(explicit.senderId, 'ou_bot');
  const conflict = normalizeHistoryMessage({
    message_id: 'feishu:om_conflict',
    chat_id: 'feishu:oc_group1',
    msg_type: 'text',
    body: { content: JSON.stringify({ text: '冲突身份' }) },
    create_time: '1700000000000',
    sender: { id: 'ou_x', sender_type: 'conflict' },
  }, 'feishu:oc_group1');
  assert.equal(conflict.senderType, 'conflict');
  const post = normalizeHistoryMessage(historyItem({
    message_id: 'feishu:om_post',
    msg_type: 'post',
    body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: '富文本历史' }]] } }) },
  }), 'feishu:oc_group1');
  assert.equal(post.contentText, '富文本历史');
  const image = normalizeHistoryMessage(historyItem({
    message_id: 'feishu:om_image',
    msg_type: 'image',
    body: { content: JSON.stringify({ image_key: 'img_1' }) },
  }), 'feishu:oc_group1');
  assert.equal(image.contentText, null);
  assert.equal(image.contentVersion, vEmpty);
});

test('isBotMessageTrigger admits readable bot text, post and card but rejects placeholders and humans', () => {
  const base = {
    senderType: 'app',
    msgType: 'text',
    contentText: '刚跑完发布，状态正常',
    mentions: [],
  };
  assert.equal(isBotMessageTrigger(base), true);
  assert.equal(isBotMessageTrigger({ ...base, senderType: 'bot' }), true);
  assert.equal(isBotMessageTrigger({ ...base, senderType: 'user' }), false);
  assert.equal(isBotMessageTrigger({ ...base, senderType: 'unknown' }), false);
  assert.equal(isBotMessageTrigger({ ...base, msgType: 'post', contentText: '富文本内容' }), true);
  assert.equal(isBotMessageTrigger({
    senderType: 'app',
    msgType: 'interactive',
    rawContent: JSON.stringify({ title: '卡片标题', elements: [[{ tag: 'text', text: '卡片正文' }]] }),
  }), true);
  assert.equal(isBotMessageTrigger({
    senderType: 'app',
    msgType: 'interactive',
    rawContent: '{}',
  }), false);
  assert.equal(isBotMessageTrigger({
    senderType: 'app',
    msgType: 'interactive',
    rawContent: JSON.stringify({ elements: [[{ tag: 'img', image_key: 'img_1' }]] }),
  }), false);
  assert.equal(isBotMessageTrigger({ ...base, msgType: 'image', contentText: '[图片]' }), false);
  assert.equal(isBotMessageTrigger({ ...base, contentText: '[图片]' }), false);
  assert.equal(isBotMessageTrigger({ ...base, contentText: '[卡片消息]' }), false);
  assert.equal(isBotMessageTrigger({
    ...base,
    contentText: '@_user_1   ',
    mentions: [{ key: '@_user_1', id: 'ou_bot', name: '小同' }],
  }), false);
  assert.equal(isBotMessageTrigger({
    ...base,
    contentText: '@小同   ',
    mentions: [{ id: 'ou_bot', name: '小同' }],
  }), false);
  assert.equal(isBotMessageTrigger({
    ...base,
    contentText: '@小同 帮我看下这个报错',
    mentions: [{ id: 'ou_bot', name: '小同' }],
  }), true);
  assert.equal(isBotMessageTrigger({
    ...base,
    contentText: '@小助手帮我看下这个报错',
    mentions: [{ id: 'ou_bot', name: '小同' }],
  }), true);
  assert.equal(isBotMessageTrigger({
    senderType: 'app',
    msgType: 'interactive',
    rawContent: JSON.stringify({ elements: [[{ tag: 'at', user_id: 'ou_bot' }]] }),
  }), false);
});

test('authorization helpers require trusted human senders for admin bypass and exclude bots', () => {
  const colleague = { approvals: { whitelist: ['ou_admin'] } };
  assert.equal(isTrustedHumanSender({ senderType: 'user' }), true);
  assert.equal(isTrustedHumanSender({ sender_type: ' USER ' }), true);
  assert.equal(isTrustedHumanSender({ senderType: 'app' }), false);
  assert.equal(isTrustedHumanSender({ senderType: 'bot' }), false);
  assert.equal(isTrustedHumanSender({ senderType: 'unknown' }), false);
  assert.equal(isTrustedHumanSender({ senderType: 'conflict' }), false);
  assert.equal(isTrustedHumanSender({ senderType: 'self' }), false);
  assert.equal(isTrustedHumanSender({ senderType: 'user', identityConflict: true }), false);
  assert.equal(isTrustedHumanSender({ senderType: 'user', senderTrusted: false }), false);
  assert.equal(isTrustedHumanSender(null), false);
  assert.equal(isTrustedHumanBatch([]), false);
  assert.equal(isTrustedHumanBatch([{ senderType: 'user' }]), true);
  assert.equal(isTrustedHumanBatch([{ senderType: 'user' }, { senderType: 'app' }]), false);
  assert.equal(isTrustedHumanBatch([{ senderType: 'unknown' }]), false);
  assert.equal(isTrustedHumanBatch([{ senderType: 'conflict' }]), false);

  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin' }]), true);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }]), true);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'app' }]), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'unknown' }]), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'conflict' }]), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user', identityConflict: true }]), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }, { id: 'ou_guest', senderType: 'user' }]), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], { allTrustedHuman: true }), true);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], { allTrustedHuman: false }), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], true), true);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], false), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], { hasBotInput: true }), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], { identityConflict: true }), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], {
    messages: [{ senderId: 'ou_admin', senderType: 'user' }],
  }), true);
  for (const messages of [
    [],
    [{ senderId: 'ou_admin', senderType: 'user' }, { senderId: 'ou_bot', senderType: 'app' }],
    [{ senderId: 'ou_admin', senderType: 'unknown' }],
    [{ senderId: 'ou_admin', senderType: 'conflict' }],
  ]) {
    assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }], { messages }), false);
  }
  assert.equal(isAdminBatchTriggered({ approvals: { whitelist: [] } }, [{ id: 'ou_admin', senderType: 'user' }], { allTrustedHuman: true }), false);
  assert.equal(isAdminBatchTriggered(colleague, []), false);
  assert.equal(isAdminTriggered(colleague, [{ id: 'ou_admin', senderType: 'app' }]), false);
  assert.equal(isAdminTriggered(colleague, [{ id: 'ou_admin', senderType: 'user' }]), true);
  const auth = buildAuthorization(colleague, [
    { id: 'ou_admin', senderType: 'app' },
    { id: 'ou_guest', senderType: 'user', name: '访客' },
    { id: 'ou_plain' },
  ]);
  assert.deepEqual(auth.triggerers.map((item) => item.id), ['ou_guest', 'ou_plain']);
  assert.equal(auth.ids.has('ou_admin'), true);
  assert.equal(auth.ids.has('ou_guest'), true);
});
