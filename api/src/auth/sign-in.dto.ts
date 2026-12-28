import { ApiProperty } from '@nestjs/swagger';
import { Role } from '../generated/prisma/enums.js';
import type { Assert, Matches } from '../http/matches.js';
import type { Profile, SignedIn } from './sign-in.service.js';

export class GoogleSignInDto {
  @ApiProperty({ description: 'ID token given by Google Identity Services' })
  idToken: string;
}

export class AuthMethodsDto {
  @ApiProperty({ description: 'Whether POST /auth/demo signs a visitor in' })
  demo: boolean;

  @ApiProperty({
    type: 'integer',
    description: 'The longest list POST /bulk takes here',
  })
  maxBulkCodes: number;
}

export class ProfileDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  email: string;

  @ApiProperty({ type: String, nullable: true })
  name: string | null;

  @ApiProperty({ enum: Role })
  role: Role;
}

export class SignedInDto {
  @ApiProperty({ description: 'Bearer token of the API, valid for 15 minutes' })
  accessToken: string;

  @ApiProperty({ type: ProfileDto })
  user: ProfileDto;
}

export type ProfileMatches = Assert<Matches<ProfileDto, Profile>>;
export type SignedInMatches = Assert<
  Matches<SignedInDto, Omit<SignedIn, 'refresh'>>
>;
