import { importPKCS8, SignJWT, type JWTPayload } from 'jose';

// A self-signed test certificate and its key, standing in for Google's
// Firebase signing certificates. Never used outside tests.
export const testCertificate = `-----BEGIN CERTIFICATE-----
MIIC8jCCAdqgAwIBAgIUSNeH+C/5Ho4FbDv5uhecEQJ55lQwDQYJKoZIhvcNAQEL
BQAwGDEWMBQGA1UEAwwNdmVudHJpbG8tdGVzdDAgFw0yNjExMTgwMDQwNTZaGA8y
MTI2MTAyNTAwNDA1NlowGDEWMBQGA1UEAwwNdmVudHJpbG8tdGVzdDCCASIwDQYJ
KoZIhvcNAQEBBQADggEPADCCAQoCggEBANhzzyFhXHZVugiy75/J9xmi6KWmWlAF
4hVa0obviJbWTVFQ+KzBxPUPBa+rGeF6sdA9JcYCYWviNq7JmydB1ZzB6Ij7STkr
C1n8HhWqt7utIYSYivraAdd36iUVYhDjEk+RDsQdBvp/PaT9b2FjjPyltsSD16/j
m6/UjR1C+Gaz9hXpJ8nAUKngipMm9Y4IClUdKawsgVZ4ScBQcBfvYsvtXXrScrDn
rrdnxuc6C1NSK2fxm1sZy6uwIFPlsD1lJI5TqGMnHUzopaTyeoq9zKMvEni4YGnn
psQsU8gVWaYGQ7kcEMXm4cT9MrtSO9PKZsjQxGV/sCqKFits5ILScVUCAwEAAaMy
MDAwHQYDVR0OBBYEFB6HD20odOyRD8sUVkLMZeUco+tbMA8GA1UdEwEB/wQFMAMB
Af8wDQYJKoZIhvcNAQELBQADggEBAG4ASEc49X9IEWKGLBSFiMpjf4ir083RGYxt
HyjEzhMvcPPx71fsWNqpAZ711DVHlK978vru18prm1hC8xZsG84q3nLPDCcVHJoJ
zWCyiltfbJT6uMx7FdclgUT2O3gXap+34pYudAVLG7DY5bbPCOLeo5vvTccyBahf
H9gvEywpFXJGs/0tQrkwXidlCzJQeHxNmHiDOehAExzG2SBgB81Aoyvem3cqJGn6
FyJlASzo2dgTS9OKvnqPeaDWSz4K+ix9fRYUvHgQOFwHq5BBBTWikJQWC+HJ/nDg
WzDeQgk+m7DsZc6CJ9axyduGKbhIOpDX8w0ijqoDyMCFkfOvP4I=
-----END CERTIFICATE-----`;

export const testPrivateKey = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDYc88hYVx2VboI
su+fyfcZouilplpQBeIVWtKG74iW1k1RUPiswcT1DwWvqxnherHQPSXGAmFr4jau
yZsnQdWcweiI+0k5KwtZ/B4Vqre7rSGEmIr62gHXd+olFWIQ4xJPkQ7EHQb6fz2k
/W9hY4z8pbbEg9ev45uv1I0dQvhms/YV6SfJwFCp4IqTJvWOCApVHSmsLIFWeEnA
UHAX72LL7V160nKw5663Z8bnOgtTUitn8ZtbGcursCBT5bA9ZSSOU6hjJx1M6KWk
8nqKvcyjLxJ4uGBp56bELFPIFVmmBkO5HBDF5uHE/TK7UjvTymbI0MRlf7AqihYr
bOSC0nFVAgMBAAECggEAL7lTC0NV+WJb5vSa+FJ1uLGOVY2o3nl5mGdCwU0ZgtZj
zEDL331GsZh7ErkpNumQQH9m73JRbBG/qEibvKtbj5lCbcdn5OKseU3pDTJrmcXp
vLxMclQ0cT9HgR8mlN4YCLKNPKjAw+TfoNvfHawvJvpbopcGLIoE5t74sSG1tqDh
vzeRCh52WYhaui2HSPTT4XBSriG2qz1qeSp1n7LtUFvYJQP/YDl+jZHyLoCDbMzc
3WqdjVgKZWpiE21WDzLMUWipPy0kgpw9XolUhOlemSBO6B2nlzVqilIuAN2u5z3e
EXx3b7AkX0vSUhSTLF3OTQY5Xd/7vTJTboz5+krJ4QKBgQD2xtxKEw0sOcQgTxso
SkCw+48C0tXDqiqIkgUd7Oynd6DdWgT42km2uGVKpioCowkLXLWQ2jsKQFjI1wuW
k0M0b14rkkMuhfHI6/0rsgmo+0yx0GTvk8S1BmMggg/FjjkaFApyCcLTdjqtTUCt
nJaeYx0uHlHFOO2k1CuBA0LBNQKBgQDgis6fiv4y+pkJpwB8a34qLd32eYVJLtno
GAVxEl7V5ipXx/ggRdFB+ZalAxUKSC/U86HJsCQHCrE9ffOyTjVPjU+3HX+vRIas
IUGu4jy2Ms94Dtrl40lYUOsL5cudLI5WsjopT6pTA3uvEe924AYaIruA+yEUf868
4KvTK4AToQKBgHEQvd+miPOJaAXRmMTF+IveRjDp/o0OizxVgsiqQ+ea1PZ2By8p
fHqeU7J3HWpl3n/5MysyAbj5sHQcqy+LO1Br8j6OXf+T2SrQjQeXI/vrX8FclNJ7
5rV2PranQKioOBttsTd8p2oRkmLSsV6aDxx0lusJczeklKVfnKsYnl49AoGBAKJf
vkthF7GFxmVUfuV6ViHqSTiTZ+8kEi/kLws1XZ8Qck5ILQYpdsle07FAKVbmHLDB
/Zz74xG0ibcN/cxTAfolFiA1FMCJrVmMMxNkRsL6u0z2cRUM510WJuLTqgpezg+j
kquNEH43ZpmTPreYCNGdjDoZYDKSuc2cKqTqMBQBAoGBAMP3TCVL/xAyq8SgwgSS
lMME0ictr5SuKFuDo1g8D79QhVcthqRvVwIQO5R2ROXahPbaZbyk3vg7hdNy4yoQ
bbOYeZ6JUDHrjCC/1TwawSNpBcMypf+zM4LTrfkBXr4tO+8QMhs7D6tOAEqgpjEx
cxfw8F4BUcFo2bTkCRHaXy6t
-----END PRIVATE KEY-----`;

export async function testIdToken(
  project: string,
  account: string,
  claims: JWTPayload,
  kid = 'key',
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iat: now,
    exp: now + 300,
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer('https://securetoken.google.com/' + project)
    .setAudience(project)
    .setSubject(account)
    .sign(await importPKCS8(testPrivateKey, 'RS256'));
}
