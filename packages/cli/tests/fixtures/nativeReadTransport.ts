import { request, type IncomingMessage, type ServerResponse } from "http";
import { Readable, Writable } from "stream";
export interface FixtureAnswer { status:number; body:string; headers:Record<string,string|string[]|undefined> }
export type FixtureRouter=(req:IncomingMessage,res:ServerResponse)=>Promise<void>;
export function directFixtureRequest(direct:FixtureRouter,method:string,path:string,body?:string,headers:Record<string,string>={}):Promise<FixtureAnswer> {
    // In-process stream boundary: invokes the real router and body readers,
    // not a network listener. The same tests also run against a real Unix
    // socket under CI; keep the two evidence levels distinct.
    const req = Object.assign(
      Readable.from(body === undefined ? [] : [Buffer.from(body)]),
      {
        method,
        url: path,
        headers: Object.fromEntries(
          Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
        ),
      },
    ) as unknown as IncomingMessage;
    let status = 0;
    const fields: Record<string, string | string[] | undefined> = {};
    const chunks: Buffer[] = [];
    const output = new Writable({
      write(chunk, encoding, done) {
        chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding),
        );
        done();
      },
    });
    const res = Object.assign(output, {
      writeHead(code: number, values: Record<string, string> = {}) {
        status = code;
        Object.assign(
          fields,
          Object.fromEntries(
            Object.entries(values).map(([k, v]) => [k.toLowerCase(), v]),
          ),
        );
        return output;
      },
      setHeader(k: string, v: string) {
        fields[k.toLowerCase()] = v;
        return output;
      },
      writeContinue() {},
    }) as unknown as ServerResponse;
    const finished = new Promise<void>((ok, bad) => {
      output.once("finish", ok);
      output.once("error", bad);
    });
    return Promise.all([direct(req, res), finished]).then(() => ({
      status,
      headers: fields,
      body: Buffer.concat(chunks).toString("utf8"),
    }));
}
export function unixFixtureRequest(socket:string,method:string,path:string,body?:string,headers:Record<string,string>={}):Promise<FixtureAnswer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: socket, method, path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}