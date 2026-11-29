// Synthetic placeholders only. CRLF is intentional in all MIME fixtures.
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAIAAABqVuVZAAAAlklEQVR4nO3YwQmAMBQFwbRkT5ZoOzZgE1pCCF42MPDOSzLHP+7nXdpxXkvbvT92/wAgQO0+IECAAAEK9wEBAgQIULgPCNBPoNqDan1AgAABAhTuAwIECBCgcB8QIECAAIX7DmaTAQIECBCgcB8QIECAAIX7gAABAgQo3HcwmwwQIECAAIX7gAABAgQo3AcECBAgQOH+ByjattElC47uAAAAAElFTkSuQmCC', 'base64');
export const txt = Buffer.from('Synthetic download fixture\n');
export const eml = Buffer.from([
  'From: Synthetic Sender <sender@example.invalid>', 'To: recipient@example.invalid',
  'Cc: copy@example.invalid', 'Subject: Synthetic multipart', 'Date: Sat, 01 Jan 2000 12:00:00 +0000',
  'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="synthetic-boundary"', '',
  '--synthetic-boundary', 'Content-Type: text/plain; charset=utf-8', '', 'Synthetic plain body',
  '--synthetic-boundary', 'Content-Type: text/plain; name="nested.txt"', 'Content-Disposition: attachment; filename="nested.txt"',
  'Content-Transfer-Encoding: base64', '', txt.toString('base64'), '--synthetic-boundary--', '',
].join('\r\n'));
export const htmlEml = Buffer.from([
  'From: sender@example.invalid', 'Subject: Synthetic HTML only', 'Content-Type: text/html; charset=utf-8', '',
  '<html><head><title>HEAD_SECRET</title></head><body><p onclick="HANDLER_SECRET">Safe HTML body</p>',
  '<img src="https://external.example.invalid/IMAGE_SECRET" srcset="SRCSET_SECRET" style="STYLE_ATTRIBUTE_SECRET">',
  '<script>SCRIPT_SECRET</script><style>STYLE_SECRET</style><template>TEMPLATE_SECRET</template>',
  '<a href="https://external.example.invalid/LINK_SECRET">Readable link</a><img src="cid:CID_SECRET"></body></html>', '',
].join('\r\n'));
export function nested(depth) {
  const lines = ['Subject: Nested'];
  for (let i = 0; i < depth; i++) lines.push(`Content-Type: multipart/mixed; boundary=b${i}`, '', `--b${i}`);
  lines.push('Content-Type: text/plain', '', 'Text');
  for (let i = depth - 1; i >= 0; i--) lines.push(`--b${i}--`);
  return Buffer.from(lines.join('\r\n'));
}
export function manyParts(n) {
  return Buffer.from(['Subject: Many parts', 'Content-Type: multipart/mixed; boundary=b', '',
    ...Array.from({ length: n }, () => ['--b','Content-Type: text/plain','','Body']).flat(), '--b--',''].join('\r\n'));
}
