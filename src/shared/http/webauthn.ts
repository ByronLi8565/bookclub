import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { Schema } from "effect";

const credentialWith = (response: Record<string, typeof Schema.String>) =>
  Schema.is(
    Schema.Struct({
      id: Schema.String,
      rawId: Schema.String,
      type: Schema.Literal("public-key"),
      clientExtensionResults: Schema.Record(Schema.String, Schema.Unknown),
      response: Schema.Struct({ clientDataJSON: Schema.String, ...response }),
    }),
  );

const isRegistration = credentialWith({ attestationObject: Schema.String });
const isAuthentication = credentialWith({
  authenticatorData: Schema.String,
  signature: Schema.String,
});

// Declared rather than decoded, so the verifier receives the browser's whole answer.
export const RegistrationResponse = Schema.declare<RegistrationResponseJSON>(
  (value): value is RegistrationResponseJSON => isRegistration(value),
);
export const AuthenticationResponse = Schema.declare<AuthenticationResponseJSON>(
  (value): value is AuthenticationResponseJSON => isAuthentication(value),
);
