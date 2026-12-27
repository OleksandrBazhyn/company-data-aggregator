import { Module } from '@nestjs/common';
import { OAuth2Client } from 'google-auth-library';
import {
  GoogleIdTokenVerifier,
  GoogleTokenVerifier,
} from './google-verifier.js';
import { Sessions } from './sessions.js';
import { SignInController } from './sign-in.controller.js';
import { SignInService } from './sign-in.service.js';

/** Of each attempt to read the keys of Google. */
const GOOGLE_TIMEOUT_MS = 5000;

@Module({
  controllers: [SignInController],
  providers: [
    SignInService,
    Sessions,
    {
      provide: GoogleTokenVerifier,
      useFactory: () =>
        new GoogleIdTokenVerifier(
          () =>
            new OAuth2Client({
              transporterOptions: { timeout: GOOGLE_TIMEOUT_MS },
            }),
        ),
    },
  ],
})
export class SignInModule {}
