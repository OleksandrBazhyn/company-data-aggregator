import { ApiProperty } from '@nestjs/swagger';
import { Role } from '../generated/prisma/enums.js';

export class GoogleSignInDto {
  @ApiProperty({ description: 'ID token given by Google Identity Services' })
  idToken: string;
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
