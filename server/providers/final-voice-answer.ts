export type SemanticChatDelta = {
  type?: string;
  message_id?: string;
  content?: string;
  tool_call_id?: string;
  name?: string;
};

/** 语音不能撤回：运行完成前不播中间消息，只选最后一次工具执行后的助手结论。 */
export class FinalVoiceAnswer {
  private messages = new Map<string, { text: string; tool: boolean; at: number }>();
  private sequence = 0;
  private lastTool = 0;
  private size = 0;

  push(delta: SemanticChatDelta) {
    if (!['message_delta', 'tool_call', 'tool_call_delta'].includes(delta.type ?? '')) return;
    const at = ++this.sequence;
    const id = delta.message_id ?? '';
    const row = this.messages.get(id) ?? { text: '', tool: false, at: 0 };
    if (delta.type === 'tool_call' || delta.type === 'tool_call_delta') {
      this.lastTool = at;
      row.tool = true;
      this.messages.set(id, row);
      // 老接口缺少 message_id：工具之后是新一轮模型输出，不沿用工具前正文。
      if (!id) this.messages.delete(id);
      return;
    }
    if (!delta.content) return;
    this.size += delta.content.length;
    if (this.size > 262144 || this.messages.size > 128) throw new Error('Yuxi chat 回答超过大小限制。');
    row.text += delta.content;
    row.at = at;
    this.messages.set(id, row);
  }

  finish() {
    const row = [...this.messages.values()]
      .filter(message => !message.tool && message.at > this.lastTool && message.text.trim())
      .sort((a, b) => b.at - a.at)[0];
    return (row?.text ?? '').replace(/<think\b[^>]*>[\s\S]*?(?:<\/think\s*>|$)/giu, '').trim();
  }
}
