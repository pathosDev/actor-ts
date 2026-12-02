# Test-only TLS material for certificate rotation

One throwaway CA and two leaves it signed — `first` and `second`, both for
`localhost` / `127.0.0.1`, usable as server and client certificates — so a
test can start a cluster transport on one, rotate it to the other and tell
from the certificate a new handshake presents which one is in force (#1172).
The leaves differ only in their common name.

**The private keys are committed on purpose and protect nothing.**  They sign
certificates issued by a CA that exists only in this directory.  Never use
them outside a test.

Valid for ten years from 2026-12-02.  To regenerate (OpenSSL 3; on Git Bash,
`MSYS_NO_PATHCONV=1` keeps the `/CN=` subject from being read as a path):

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout ca-key.pem -out rotation-ca.pem -days 3650 -subj "/CN=actor-ts rotation test CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
printf "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth,clientAuth\n" > leaf.ext
for n in first second; do
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout $n-key.pem -out leaf.csr -subj "/CN=$n"
  openssl x509 -req -in leaf.csr -CA rotation-ca.pem -CAkey ca-key.pem -CAcreateserial \
    -out $n-cert.pem -days 3650 -extfile leaf.ext
done
rm ca-key.pem leaf.csr leaf.ext rotation-ca.srl
```

The CA key is deleted after signing; a regenerated set replaces all five files
together.
