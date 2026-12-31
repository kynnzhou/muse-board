export function groupMessageBody(content: string, textAttachment: string) {
  return { content: content.trim(), textAttachment: textAttachment || null };
}

// Stored messages have already been routed and may include untrusted attachment text.
export function groupResendBody<T>(content: string, targets: T[]) {
  if (!targets.length) return null;
  return { ...groupMessageBody("", content), targetMembers: targets };
}
