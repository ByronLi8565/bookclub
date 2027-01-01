import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Data, Effect } from "effect";
import { bookclubClient } from "../net/bookclubClient.ts";

/** Carries the same `error` code field the API's own errors do. */
class PasskeyCeremonyFailed extends Data.TaggedError("PasskeyCeremonyFailed")<{
  readonly error: "passkey_cancelled";
}> {}

const prompt = <Response>(ask: () => Promise<Response>) =>
  Effect.tryPromise({
    try: ask,
    catch: () => new PasskeyCeremonyFailed({ error: "passkey_cancelled" }),
  });

export const registerPasskey = (label: string) =>
  Effect.gen(function* () {
    const { auth } = yield* bookclubClient;
    const optionsJSON = yield* auth.passkeyRegistrationOptions({});
    const response = yield* prompt(() => startRegistration({ optionsJSON }));
    yield* auth.verifyPasskeyRegistration({ payload: { response, label } });
  });

export const passkeyLogin = (email: string) =>
  Effect.gen(function* () {
    const { auth } = yield* bookclubClient;
    const optionsJSON = yield* auth.passkeyLoginOptions({ payload: { email } });
    const response = yield* prompt(() => startAuthentication({ optionsJSON }));
    return yield* auth.verifyPasskeyLogin({ payload: { response } });
  });

export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && !!window.PublicKeyCredential;
}
