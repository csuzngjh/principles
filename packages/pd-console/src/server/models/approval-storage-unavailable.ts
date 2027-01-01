export class ApprovalStorageUnavailable extends Error {
  constructor() {
    super('Approval data is unavailable. Retry after the workspace state is available.');
  }
}
