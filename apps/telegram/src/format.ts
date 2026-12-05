const REPLY_LIMIT = 4096;

/** Делит ответ по лимиту Telegram и сохраняет символы на границе частей */
export function splitOwnerReply(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (text.length - start > REPLY_LIMIT) {
    let end = start + REPLY_LIMIT;
    const next = text.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) end -= 1;
    parts.push(text.slice(start, end));
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}

/** Допуск владельца только в личный чат */
export function isOwner(
  fromId: number | undefined,
  chatType: string | undefined,
  ownerId: string,
): boolean {
  return (
    chatType === "private" && fromId !== undefined && String(fromId) === ownerId
  );
}

export function approvalButtons(requestId: string): {
  yes: string;
  no: string;
} {
  return { yes: `apr:${requestId}:y`, no: `apr:${requestId}:n` };
}

export function parseApprovalCallback(
  data: string,
): { requestId: string; approved: boolean } | undefined {
  const match = /^apr:([0-9a-fA-F-]{36}):([yn])$/.exec(data);
  if (!match) return undefined;
  return { requestId: match[1]!, approved: match[2] === "y" };
}
