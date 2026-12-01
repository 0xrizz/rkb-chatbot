import { handleQrisRequest, type QrisEnv } from "./handler";

export { computeCrc16CcittFalse } from "./crc16";
export { handleQrisRequest, type QrisEnv } from "./handler";
export {
  mutateStaticQrisToDynamic,
  QrisValidationError,
  type QrisValidationErrorCode,
} from "./tlv";

export default {
  async fetch(request: Request, env: QrisEnv): Promise<Response> {
    return handleQrisRequest(request, env);
  },
};
