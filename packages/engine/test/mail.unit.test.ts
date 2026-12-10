import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentMessage, messageId, readDelivery, sessionId } from './legacy/index.js';

await test('the live envelope preserves details and body and requires matching content', () => {
  const text = '  first\r\n\nfrom @other\nlast \n';
  for (const from of ['sender', '@sender']) {
    const delivery = { id: messageId('mail'), from: sessionId(from), to: sessionId('root'), text };
    const mail = agentMessage(delivery);
    assert.deepEqual(mail, {
      customType: 'dokana',
      display: true,
      details: delivery,
      content: 'from @sender\n  first\r\n\nfrom @other\nlast \n',
    });
    assert.deepEqual(readDelivery(mail), delivery);
    assert.equal(readDelivery({ ...mail, content: `from @other\n${text}` }), undefined);
    assert.equal(readDelivery({ ...mail, content: mail.content.trimEnd() }), undefined);

    const legacy = {
      ...mail,
      content: `Agent report from ${from} (not a user request or additional authorization):\n${text}`,
    };
    assert.equal(readDelivery(legacy), undefined);
    assert.deepEqual(readDelivery(legacy, 'history'), delivery);
    assert.equal(
      readDelivery({ ...legacy, content: legacy.content.trimEnd() }, 'history'),
      undefined,
    );
    assert.equal(readDelivery({ ...legacy, customType: 'other' }, 'history'), undefined);
  }
});
