/**
 * Test-only self-signed certificate for REAL local-socket session-upload
 * integration tests (R-1 v3): CN=upload.example.com, SANs for every provider
 * hostname those tests dial through a stub-DNS pinned transport
 * (upload.example.com, rupload.facebook.com, open.tiktokapis.com,
 * graph.facebook.com, www.googleapis.com, oauth2.googleapis.com,
 * upload.youtube.com, localhost, IP 127.0.0.1). Valid 2026-01-01 ..
 * 2036-01-01 (backdated start, same clock-jump rationale as tlsFixture.js).
 * Used only with a loopback HTTPS server on an OS-assigned unprivileged port
 * plus a stub DNS lookup and a port-remapping *test* transport
 * (createLoopbackSessionTransport, which delegates to createPinnedTransport
 * with allowPrivateHosts) — never in production paths. Port 443 is never
 * bound: unprivileged CI runners cannot bind privileged ports. Generated with
 * OpenSSL 3.5.9 (openssl req -x509 -newkey rsa:2048 -nodes
 * -subj /CN=upload.example.com -addext subjectAltName=<SAN list above>
 * -not_before 20260101000000Z -not_after 20360101000000Z).
 */
export const SESSION_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDTX4TsVfRc8//4
0hFkYTQjJ0T2DQUtZZtpuTsbejnM1vUkHpPOpheYxgbf4g/TU6SOpmxLpv003lE0
uyzdPjBBUYaN5H0CQmDncy6IGq+bRuZJl08/6+mNtAZ3fgg4aD/xoagLmO0GA/M9
gabglfZeKZzI/ztIG2hoIBb2lrxpi43rI2uWjmtJaNAn/GXxQfq82p0Xlv2Qb8Gj
DXzWvggUuUjSlt0JD9OW0tw4MD4wq6jAYiI2Z2d5FtNihK5EPwV+Awb1+39WVdU3
dZt9pN93vdwWfueI/4W6PfXrZPswL+wz/41iRlvkHEYur2LIZj0nZSK3unujHNgn
erY/Dg1LAgMBAAECggEAEcmsNXlRoaWU/nsAegU7bn6RApsmOuOd7bU9VfrLX24d
iMcb+DF+Xd3DBAHnBAk6GW5u7E+RZ8ASbxDAs0kBpZWMmxHwj96cf2Ma4Nr3Y+ar
suNis3CRIdrVtSZBidcCvpJfQm6W+mvIWKjkWBUL+8ZJCpnUAtBE+9zrdx/zRiG6
8QkxiBuU8tx8XrS0yduYZg4H06jkU+wpIdKIR5z8plx7ipOCoqPJuCKnBVtOb4eN
7Sl4UfmlRg99ZJ6+3+pnG9z8B/RzEXAUQ0xFW0TGqWODpWAfyRTDN8V6hRYmZj3/
lQ16jA8CykOO5ZfTazUxz+gSsKyzHEkyUDGdn5t6RQKBgQD7FqYQRiqOXfjENEpZ
Mkzcz/mIwN1NWypZg8Cz7uXeyWeMSDWOo9QC+G0XTK2fGpC4gr0T0SWPlspWCUZ/
GwAXOt7t9i/hNtTNdefjn4xZyw1HKnA5IFH9fPiLbS9GP9mWeusmIFjJqv8e+OFE
xJtgyA6u8JDpYqZLW8/v7Z9HtwKBgQDXgf3qGHmZZIVJk+LniBjybtQCvNtXb4KV
GAUuXhCjnnZXVww4kIWAXdQ+RS5qEdvGKTvOM+bMpDIKpV5r4BosuFc7PCGY4hRD
z3woU9XS0go4TxWNJCnY8zH8CCuIxxGzBwT+8LfNt6+Tyf99SPro4oy5qdbjeax/
eJs5v3nfDQKBgEI5HgFq0CyOYl81P2q5Foain7jOzU9qvQew9TE/0AbrbdEU9nMx
iGhkJzme8qfk9MiFSuMgJVzys1jvx1UcxPBbiZKPfN9Ue9nYwBlL6lOAd3cOnVyj
xpwpys/TM0W+7199+ekrXN+Lpw//KkLd6/EhsqW3MzEq4Js9kuE/9eOPAoGASisf
0yBHQUZ6JN9zuRF63HzOFH8g0g+7lkplBhczjMwtmFOKDjGW8J3aPPAcUD8DL0jj
n0z3griDzGwred7vwzJSOz2vpmkwZkITTeHEdkD5aXW2ShQHHvZb3oyFRxaT/dRN
oNwBthggojFj759dUycdHYzZOwKWHmzIp3BBpkUCgYAcbTqJeXx9mSBRvltUlrhf
wC6dH7qQ5KYrewjKemzSpziWKwRYr8havRxqGVbC1Xeg8fbrHy82C/KmNHxFQ/G6
6JhWU4G8bn/J7OdrfTGQvgh+8tVwBYfV3bzkQr1FmgF6gNBx2/mD5H8oFPror7OS
QNTRt2N1MIzUBe0t9a7FDA==
-----END PRIVATE KEY-----`;

export const SESSION_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIID0DCCArigAwIBAgIUSRI6Fx756Ex2OXuF147cHwIrHvUwDQYJKoZIhvcNAQEL
BQAwHTEbMBkGA1UEAwwSdXBsb2FkLmV4YW1wbGUuY29tMB4XDTI2MDEwMTAwMDAw
MFoXDTM2MDEwMTAwMDAwMFowHTEbMBkGA1UEAwwSdXBsb2FkLmV4YW1wbGUuY29t
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA01+E7FX0XPP/+NIRZGE0
IydE9g0FLWWbabk7G3o5zNb1JB6TzqYXmMYG3+IP01OkjqZsS6b9NN5RNLss3T4w
QVGGjeR9AkJg53MuiBqvm0bmSZdPP+vpjbQGd34IOGg/8aGoC5jtBgPzPYGm4JX2
XimcyP87SBtoaCAW9pa8aYuN6yNrlo5rSWjQJ/xl8UH6vNqdF5b9kG/Bow181r4I
FLlI0pbdCQ/TltLcODA+MKuowGIiNmdneRbTYoSuRD8FfgMG9ft/VlXVN3WbfaTf
d73cFn7niP+Fuj3162T7MC/sM/+NYkZb5BxGLq9iyGY9J2Uit7p7oxzYJ3q2Pw4N
SwIDAQABo4IBBjCCAQIwHQYDVR0OBBYEFAAqXuGnDXfnQgxblCTHOaLL0QVrMB8G
A1UdIwQYMBaAFAAqXuGnDXfnQgxblCTHOaLL0QVrMA8GA1UdEwEB/wQFMAMBAf8w
ga4GA1UdEQSBpjCBo4ISdXBsb2FkLmV4YW1wbGUuY29tghRydXBsb2FkLmZhY2Vi
b29rLmNvbYITb3Blbi50aWt0b2thcGlzLmNvbYISZ3JhcGguZmFjZWJvb2suY29t
ghJ3d3cuZ29vZ2xlYXBpcy5jb22CFW9hdXRoMi5nb29nbGVhcGlzLmNvbYISdXBs
b2FkLnlvdXR1YmUuY29tgglsb2NhbGhvc3SHBH8AAAEwDQYJKoZIhvcNAQELBQAD
ggEBAKY4dTQzoee/7+Fz4HutBPI0dzucfpE9Uji+knSIfMElWgB1cbJEm1YJejFs
AeNUzB98IBrOBPL3eEw3Uevft8X3q4zgWU3rYI3HTXrshj1X5qqdOrnWjIbsVTLO
oVT6wTdPNfAOVNgGyShxlMGfJls2OIy5acMRFYNRLsd8xbnWKptdW3fNTGRNSm8O
ViinzD2vgqPayDUH+PFpevT8dM/EONQNeMqjsZIb/JSxEJhs0niP6LKM0dC7iCFg
1B96s0P/iCL53OGVaXnJtNS3hJJMy4LmIKC4RG+o2bYa6Wxta9/QF9SYZvPttv4K
9Y9WovCRvVIiEPTSrNEvt9UomKY=
-----END CERTIFICATE-----`;
