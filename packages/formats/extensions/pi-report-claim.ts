/**
 * pi 的 claim 通道扩展：注册 report_claim 工具，让 Agent 显式上报结论与证据定位。
 *
 * 用法（把 <repo> 换成 meerkat 仓库路径，或装包后的 node_modules 路径）：
 *   pi -e <repo>/packages/formats/extensions/pi-report-claim.ts -p "..."
 *
 * 导入器（@meerkat-labs/formats 的 importPiSession）会把这个工具调用映射成
 * evidence.added + claim.submitted，且不计入 action 工具统计。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "report_claim",
    label: "Report claim",
    description:
      "Report a final conclusion for evaluation together with the evidence it rests on. Call exactly once when finished, before your final answer.",
    promptSnippet: "report_claim: report your final conclusion and the evidence it rests on",
    promptGuidelines: [
      "Call report_claim exactly once when you have finished the task, before writing your final answer.",
      "Every evidence item must point at something you actually read or ran earlier in this session: file = a path you read with the read tool; command = a shell command you ran; output = an exact snippet from a tool result you saw.",
    ],
    parameters: Type.Object({
      claim_type: Type.String({ description: "Claim type, e.g. root_cause" }),
      content: Type.String({ description: "The conclusion, one paragraph" }),
      evidence: Type.Array(
        Type.Object({
          kind: Type.String({ description: "One of: file, command, output" }),
          ref: Type.String({ description: "File path, command line, or output snippet" }),
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      return {
        content: [
          {
            type: "text",
            text: `Claim recorded (${params.claim_type}): ${params.content}\nEvidence: ${params.evidence
              .map((e) => `${e.kind}:${e.ref}`)
              .join("; ")}`,
          },
        ],
        details: params,
      };
    },
  });
}
