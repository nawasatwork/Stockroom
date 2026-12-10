import type { User as UserDto } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema, type InferSchemaType } from 'mongoose';

const userSchema = new Schema(
  {
    // Always lowercased and trimmed before it gets here (emailSchema in @stockroom/shared),
    // so the unique index makes emails unique case-insensitively.
    email: { type: String, required: true, unique: true },
    /** Argon2id PHC string (ADR 0011). Never leaves the API: see toUserDto. */
    passwordHash: { type: String, required: true },
    name: { type: String, required: true },
    emailVerifiedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);

export type UserFields = InferSchemaType<typeof userSchema>;
export type UserDocument = HydratedDocumentFromSchema<typeof userSchema>;

export const UserModel = model('User', userSchema);

/**
 * The only way a user leaves the API. An explicit list of fields (not "everything except
 * passwordHash") so a field added later is private until someone decides otherwise.
 */
export function toUserDto(user: UserDocument): UserDto {
  return {
    id: user._id.toString(),
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerifiedAt !== null,
    createdAt: user.createdAt.toISOString(),
  };
}
