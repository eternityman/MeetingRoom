export function createMockLLM(label = 'Mock AI') {
  return {
    async chat({ system = '', messages = [] }) {
      const last = [...(messages || [])].reverse().find(m => m.role === 'user');
      const raw = typeof last?.content === 'string'
        ? last.content
        : Array.isArray(last?.content)
          ? last.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
          : '';
      if (system.includes('MODE:synthesize-spec')) {
        return {
          content: [{
            type: 'text',
            text: [
              '# 执行规格（Consensus Spec）',
              '',
              '## 1. 目标仓库与生效边界',
              '- 目标工作区：以房间绑定目录为准',
              '- 原则：只改与本共识直接相关的模块，不扩散无关改动',
              '',
              '## 2. 核心决策',
              '- 按已确认共识实施结构化拆分与清晰状态流转',
              '- 保持只读讨论与代码实施的明确边界',
              '',
              '## 3. 验收标准',
              '- 相关单元测试全部通过',
              '- 目标仓库产生可核验的代码变更与验证记录',
            ].join('\n'),
          }],
          stop_reason: 'end_turn',
          model: 'mock-model',
        };
      }
      return {
        content: [{
          type: 'text',
          text: `【${label} · 演示回复】已收到议题：「${raw.slice(0, 80) || '无正文'}」。\n\n- **赞同点**：方向清晰，边界拆分合理。\n- **风险提醒**：落地前需要明确目标仓库路径和验收测试命令。\n- **建议下一步**：勾选本条为共识后，点击「提炼执行规格」生成标准 Spec。`,
        }],
        stop_reason: 'end_turn',
        model: 'mock-model',
      };
    },
  };
}
