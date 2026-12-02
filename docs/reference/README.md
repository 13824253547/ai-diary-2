# Reference Docs

This folder is the preferred home for project reference material that should influence implementation decisions.

## Put These Here

- page structure notes
- module boundaries
- business rules
- release identity notes
- UI and interaction constraints
- verification summaries that still matter to future work

## Priority

Files in this folder are project-local references and should be preferred over:

- parent-folder notes
- sibling project files
- external memory
- generic agent assumptions

## Current Canonical Project References

The main local truth sources remain:

- `AGENTS.md`
- `app.json`
- `package.json`
- `eas.json`
- `src/config/app-config.ts`
- `src/store/use-app-store.ts`

## Business and Functional Specification Draft

- [橙光 AI 日记业务与功能规格说明书](business-spec/README.md)
- [需求追踪矩阵](business-spec/requirement-matrix.md)
- [待确认规则与原型差异](business-spec/open-questions.md)

This project-local draft describes the current prototype's business capabilities as the basis for later development and testing. Its unconfirmed rules remain open questions until the user confirms the intended scope.

## Implementation Tasks and Test Cases

- [真实业务实施任务与测试案例](delivery/README.md)
- [原始验收到任务与案例的覆盖矩阵](delivery/coverage.md)
- [实施决策登记](delivery/decision-register.md)

Each task and its matching test cases use separate, same-named files. Business decisions remain unconfirmed until recorded; test cases are not execution results.

## App Store Materials

- Current Chinese-only copy: [app-store-materials-brief.md](app-store-materials-brief.md)
- Word version: [app-store-materials-brief.docx](app-store-materials-brief.docx)
- Current Feishu copy: [AI旅行日记 iOS 上架材料（简版）](https://iy5fmr8b2n.feishu.cn/docx/GHjWd53Smo02h5xjD02cTDRdnWe)

当前中文稿针对中国香港复审，涵盖账号流程、举报和单向屏蔽，以及审核通知六项。实际待审构建号、真机录屏和审核账号另行核对；密码不写入本目录或飞书。旧双语稿和安装身份说明仅作为历史参考。见 [账号契约](delivery/contracts/account-auth-v1.md) 和 [运营交接](../handoff/discovery-moderation.md)。
