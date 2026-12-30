import SQL from '@nearform/sql'

export const EMAIL_CONFIRM_TOKEN_EXP = SQL`now() + interval '7 days'`
