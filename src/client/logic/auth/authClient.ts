import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { Data, Effect } from "effect";
import { bookclubClient } from "../net/bookclubClient.ts";

/** Carries the same `error` code field the API's own errors do. */
class PasskeyCeremonyFailed extends Data.TaggedError("PasskeyCeremonyFailed")<{
  readonly error: "passkey_cancelled" | "verification_failed";
}> {}

type JsonObject = { readonly [key: string]: unknown };

const isCreationOptions = (
  options: JsonObject,
): options is JsonObject & PublicKeyCredentialCreationOptionsJSON =>
  typeof options.challenge === "string" &&
  typeof options.rp === "object" &&
  typeof options.user === "object" &&
  Array.isArray(options.pubKeyCredParams);

const isRequestOptions = (
  options: JsonObject,
): options is JsonObject & PublicKeyCredentialRequestOptionsJSON =>
  typeof options.challenge === "string";

const prompt = <Options, Response>(
  options: JsonObject,
  isOptions: (options: JsonObject) => options is JsonObject & Options,
  ask: (optionsJSON: Options) => Promise<Response>,
) =>
  isOptions(options)
    ? Effect.tryPromise({
        try: () => ask(options),
        catch: () => new PasskeyCeremonyFailed({ error: "passkey_cancelled" }),
      })
    : Effect.fail(new PasskeyCeremonyFailed({ error: "verification_failed" }));

export const registerPasskey = (label: string) =>
  Effect.gen(function* () {
    const { auth } = yield* bookclubClient;
    const options = yield* auth.passkeyRegistrationOptions({});
    const response = yield* prompt(options, isCreationOptions, (optionsJSON) =>
      startRegistration({ optionsJSON }),
    );
    yield* auth.verifyPasskeyRegistration({ payload: { response, label } });
  });

export const passkeyLogin = (email: string) =>
  Effect.gen(function* () {
    const { auth } = yield* bookclubClient;
    const options = yield* auth.passkeyLoginOptions({ payload: { email } });
    const response = yield* prompt(options, isRequestOptions, (optionsJSON) =>
      startAuthentication({ optionsJSON }),
    );
    return yield* auth.verifyPasskeyLogin({ payload: { response } });
  });

export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && !!window.PublicKeyCredential;
}
