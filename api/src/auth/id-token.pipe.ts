import {
  BadRequestException,
  Injectable,
  type PipeTransform,
} from '@nestjs/common';
import * as z from 'zod';

// Far longer than an ID token of Google is.
const body = z.object({ idToken: z.string().min(1).max(8192) });

@Injectable()
export class IdTokenPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    const result = body.safeParse(value);
    if (!result.success) {
      throw new BadRequestException('idToken must be a non-empty string');
    }
    return result.data.idToken;
  }
}
