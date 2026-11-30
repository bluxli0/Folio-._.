import { ChatMessage, ConversationThread } from '../types/chat';

function escapeXml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function triggerTextDownload(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function slugifyFilename(raw: string, fallback = 'folio-export'): string {
  const clean = (raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return clean || fallback;
}

interface ExportAttachmentRef {
  dbFileId?: string;
  storage: string;
  name: string;
  mimeType: string;
  size: number;
  sha256?: string;
  workspacePath?: string;
  dbUrl?: string;
  url?: string;
}

function buildExportAttachmentRef(
  att: NonNullable<ChatMessage['attachments']>[number]
): ExportAttachmentRef {
  return {
    ...(att.dbFileId ? { dbFileId: att.dbFileId } : {}),
    storage: att.dbFileId ? 'folio-db' : att.storage || (att.workspacePath ? 'workspace' : 'reference'),
    name: att.name,
    mimeType: att.mimeType,
    size: att.size,
    ...(att.sha256 ? { sha256: att.sha256 } : {}),
    ...(att.workspacePath ? { workspacePath: att.workspacePath } : {}),
    ...(att.dbFileId
      ? { dbUrl: `/api/db/files/${encodeURIComponent(att.dbFileId)}/content` }
      : att.linkUrl
      ? { url: att.linkUrl }
      : {}),
  };
}

export function messageToXml(m: ChatMessage): string {
  const body = m.censored ? '[Censored]' : m.text || m.error || '';
  const attrs = [
    `id="${escapeXml(m.id)}"`,
    `role="${escapeXml(m.role)}"`,
    `createdAt="${new Date(m.createdAt).toISOString()}"`,
    m.modelId ? `model="${escapeXml(m.modelId)}"` : '',
    m.pinned ? `pinned="true"` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const lines = [`  <message ${attrs}>`];
  lines.push(`    <body>${escapeXml(body)}</body>`);
  if (m.attachments && m.attachments.length > 0) {
    lines.push('    <attachments>');
    for (const att of m.attachments) {
      const ref = buildExportAttachmentRef(att);
      const attAttrs = [
        ref.dbFileId ? `dbFileId="${escapeXml(ref.dbFileId)}"` : '',
        `storage="${escapeXml(ref.storage)}"`,
        `name="${escapeXml(ref.name)}"`,
        `mimeType="${escapeXml(ref.mimeType)}"`,
        `size="${ref.size}"`,
        ref.sha256 ? `sha256="${escapeXml(ref.sha256)}"` : '',
        ref.dbUrl ? `dbUrl="${escapeXml(ref.dbUrl)}"` : ref.url ? `url="${escapeXml(ref.url)}"` : '',
      ]
        .filter(Boolean)
        .join(' ');
      lines.push(`      <attachment ${attAttrs} />`);
    }
    lines.push('    </attachments>');
  }
  lines.push('  </message>');
  return lines.join('\n');
}

export function exportMessageAsJson(m: ChatMessage) {
  const payload = {
    schema: 'folio.message/v2',
    exportedAt: new Date().toISOString(),
    message: {
      id: m.id,
      role: m.role,
      ...(m.modelId ? { modelId: m.modelId } : {}),
      createdAt: new Date(m.createdAt).toISOString(),
      ...(m.pinned ? { pinned: true } : {}),
      text: m.censored ? '[Censored]' : m.text,
      ...(m.attachments && m.attachments.length > 0
        ? { attachments: m.attachments.map(buildExportAttachmentRef) }
        : {}),
    },
  };
  triggerTextDownload(
    JSON.stringify(payload, null, 2),
    `folio-message-${m.id.slice(0, 8)}.json`,
    'application/json;charset=utf-8'
  );
}

export function exportMessageAsXml(m: ChatMessage) {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<folioExport schema="folio.message/v2">',
    messageToXml(m),
    '</folioExport>',
  ].join('\n');
  triggerTextDownload(
    xml,
    `folio-message-${m.id.slice(0, 8)}.xml`,
    'application/xml;charset=utf-8'
  );
}

export function exportThreadAsMarkdown(thread: ConversationThread) {
  if (!thread || thread.messages.length === 0) return;
  const lines = [
    `# ${thread.title}`,
    '',
    ...thread.messages.flatMap((m) => {
      const speaker =
        m.role === 'user'
          ? 'User'
          : m.triModelLabel
          ? `Folio (${m.triModelLabel})`
          : 'Folio';
      const time = new Date(m.createdAt).toLocaleString();
      const body = m.censored ? '[Censored]' : m.text || m.error || '';
      const attNote =
        m.attachments && m.attachments.length > 0
          ? `\n\n_Files in Folio DB:_ ${m.attachments
              .map((a) =>
                a.dbFileId ? `\`${a.name}\` (\`dbFileId:${a.dbFileId}\`)` : `\`${a.name}\``
              )
              .join(', ')}`
          : '';
      return [`## ${speaker} (${time})`, '', `${body}${attNote}`, ''];
    }),
  ];
  triggerTextDownload(
    lines.join('\n'),
    `${slugifyFilename(thread.title, 'conversation')}.md`,
    'text/markdown;charset=utf-8'
  );
}

export function exportThreadAsJson(thread: ConversationThread) {
  if (!thread || thread.messages.length === 0) return;
  const payload = {
    schema: 'folio.thread/v2',
    exportedAt: new Date().toISOString(),
    thread: {
      id: thread.id,
      title: thread.title,
      modelId: thread.modelId,
      ...(thread.groupName ? { groupName: thread.groupName } : {}),
      ...(thread.incognito ? { incognito: true } : {}),
      createdAt: new Date(thread.createdAt).toISOString(),
      updatedAt: new Date(thread.updatedAt).toISOString(),
      messages: thread.messages.map((m) => ({
        id: m.id,
        role: m.role,
        ...(m.modelId ? { modelId: m.modelId } : {}),
        ...(m.triModelLabel ? { triModelLabel: m.triModelLabel } : {}),
        createdAt: new Date(m.createdAt).toISOString(),
        text: m.censored ? '[Censored]' : m.text || m.error || '',
        ...(m.attachments && m.attachments.length > 0
          ? { attachments: m.attachments.map(buildExportAttachmentRef) }
          : {}),
      })),
    },
  };
  triggerTextDownload(
    JSON.stringify(payload, null, 2),
    `${slugifyFilename(thread.title, 'conversation')}.json`,
    'application/json;charset=utf-8'
  );
}

export function exportThreadAsXml(thread: ConversationThread) {
  if (!thread || thread.messages.length === 0) return;
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<folioThread id="${escapeXml(thread.id)}" title="${escapeXml(thread.title)}" model="${escapeXml(thread.modelId)}" schema="folio.thread/v2" exportedAt="${new Date().toISOString()}">`,
    ...thread.messages.map(messageToXml),
    '</folioThread>',
  ].join('\n');
  triggerTextDownload(
    xml,
    `${slugifyFilename(thread.title, 'conversation')}.xml`,
    'application/xml;charset=utf-8'
  );
}
