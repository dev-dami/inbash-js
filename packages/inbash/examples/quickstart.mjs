import { Inbash } from "@dev-dami/inbash";

const runtime = await Inbash.boot({ image: { dir: "images/alpine/dist" } });
try {
  await runtime.exec("uname -s | inbash store set demo kernel", {
    grants: { store: ["demo"] },
  });
  console.log(await runtime.store("demo").get("kernel"));
} finally {
  await runtime.shutdown();
}
