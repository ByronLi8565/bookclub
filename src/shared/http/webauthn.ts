import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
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

const isCreationOptions = Schema.is(
  Schema.Struct({
    challenge: Schema.String,
    rp: Schema.Struct({ name: Schema.String }),
    user: Schema.Struct({ id: Schema.String, name: Schema.String }),
    pubKeyCredParams: Schema.Array(Schema.Unknown),
  }),
);
const isRequestOptions = Schema.is(Schema.Struct({ challenge: Schema.String }));

export const RegistrationOptions = Schema.declare<PublicKeyCredentialCreationOptionsJSON>(
  (value): value is PublicKeyCredentialCreationOptionsJSON => isCreationOptions(value),
);
export const AuthenticationOptions = Schema.declare<PublicKeyCredentialRequestOptionsJSON>(
  (value): value is PublicKeyCredentialRequestOptionsJSON => isRequestOptions(value),
);
