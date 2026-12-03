import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

export const isAlinkPackageNotice = name => /^(licen[cs]e|copying|notice)([.-]|$)/i.test(name);

// The offline installer uses a hoisted production dependency tree. Keep the
// inventory relative to that tree and preserve all upstream package files.
export async function writeAlinkLicenseInventory(app) {
  const modules=join(app,"node_modules"),items=[];
  const directoryEntries=async path=>{
    try{return await readdir(path,{withFileTypes:true});}
    catch(error){if(error.code==="ENOENT")return [];throw error;}
  };
  const inspect=async dir=>{
    for(const entry of await directoryEntries(dir)){
      if(!entry.isDirectory()||entry.name.startsWith("."))continue;
      const path=join(dir,entry.name);
      if(entry.name.startsWith("@")){await inspect(path);continue;}
      let manifest;
      try{manifest=JSON.parse(await readFile(join(path,"package.json"),"utf8"));}
      catch(error){if(error.code!=="ENOENT")throw error;}
      if(manifest?.name){
        const files=await directoryEntries(path);
        items.push({name:manifest.name,version:manifest.version,
          license:manifest.license??manifest.licenses??null,
          path:relative(modules,path).replaceAll("\\","/"),
          notices:files.filter(e=>e.isFile()&&isAlinkPackageNotice(e.name)).map(e=>e.name).sort(),
          readmes:files.filter(e=>e.isFile()&&/^readme(\.|$)/i.test(e.name)).map(e=>e.name).sort()});
      }
      await inspect(join(path,"node_modules"));
    }
  };
  await inspect(modules);
  if(!items.length)throw Error("No production dependency inventory.");
  items.sort((a,b)=>a.path.localeCompare(b.path));
  await writeFile(join(app,"license-inventory.json"),JSON.stringify({packages:items,supplementalEvidence:"licenses/README.md",
    releaseClearance:"not_granted"},null,2)+"\n");
  return {packages:items.length,missingSeparateNotice:items.filter(x=>!x.notices.length).length};
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(import.meta.filename)){
  console.log(JSON.stringify(await writeAlinkLicenseInventory(resolve(process.argv[2]??"."))));
}
