import SQL from '@nearform/sql'

export const PASSWORD_RESET_EXP = SQL`now() + interval '24 hours'`
