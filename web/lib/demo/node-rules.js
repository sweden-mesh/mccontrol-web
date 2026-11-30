// The demo's copy of the national site's node rule set (its /data/node-rules.json, W-40), as its
// scripts/node-rules.mjs wrote it on 2026-11-30, without its `source` address (no URL in our code):
// "Verify settings" reads it in the demo, which reaches no other host. test/node-rules-sample.json is
// the whole file; test/jobs-verify.test.js keeps the two equal. No DOM.
export const DEMO_NODE_RULES = Object.freeze({
 "format": 1,
 "generated": "2026-11-30T08:36:01.249Z",
 "national": {
  "radio": {
   "preset": "EU/UK (Narrow)",
   "freq": 869.618,
   "bw": 62.5,
   "sf": 8,
   "cr": 8
  },
  "path_hash_mode": 2,
  "regions": [
   "*",
   "eu",
   "europe",
   "se"
  ],
  "default_region": "se",
  "flood_max_unscoped": 16
 },
 "checks": {
  "radio": {
   "differs": "fault"
  },
  "path_hash_mode": {
   "0": "fault",
   "1": "advice"
  },
  "home_region": {
   "missing": "fault",
   "outside": "fault"
  },
  "observer_iata": {
   "differs": "fault"
  },
  "regions": {
   "missing": "advice",
   "extra": "advice"
  },
  "default_region": {
   "differs": "advice"
  },
  "flood_max_unscoped": {
   "differs": "advice"
  },
  "name": {
   "pattern": "advice"
  }
 },
 "never_checked": [
  "passwords",
  "key",
  "position",
  "wifi",
  "broker"
 ],
 "counties": {
  "10": {
   "name": "Blekinge län",
   "short": "Blekinge",
   "scope": "se-blk",
   "scope_status": "forslag",
   "iata": "RNB",
   "home_regions": [
    "se-blk"
   ],
   "municipality_prefix": "se10",
   "regions_extra": [],
   "name_prefixes": [
    "SE-BLK",
    "SE10"
   ],
   "naming": null
  },
  "12": {
   "name": "Skåne län",
   "short": "Skåne",
   "scope": "se12",
   "scope_status": "uppmatt",
   "iata": "MMX",
   "home_regions": [
    "se12"
   ],
   "municipality_prefix": "se12",
   "regions_extra": [],
   "name_prefixes": [
    "SE12"
   ],
   "naming": null
  },
  "13": {
   "name": "Hallands län",
   "short": "Halland",
   "scope": "se13",
   "scope_status": "uppmatt",
   "iata": "HAD",
   "home_regions": [
    "se13"
   ],
   "municipality_prefix": "se13",
   "regions_extra": [],
   "name_prefixes": [
    "SE13"
   ],
   "naming": null
  },
  "14": {
   "name": "Västra Götalands län",
   "short": "Västra Götaland",
   "scope": "se-vgr",
   "scope_status": "forslag",
   "iata": "GOT",
   "home_regions": [
    "se-vgr"
   ],
   "municipality_prefix": "se14",
   "regions_extra": [],
   "name_prefixes": [
    "SE-VGR",
    "SE14",
    "SE-GOT"
   ],
   "naming": {
    "format": "SE-GOT-<Beskrivning>",
    "format_en": "SE-GOT-<Description>",
    "group": "GBG Mesh"
   }
  },
  "17": {
   "name": "Värmlands län",
   "short": "Värmland",
   "scope": "se17",
   "scope_status": "uppmatt",
   "iata": "KSD",
   "home_regions": [
    "se17"
   ],
   "municipality_prefix": "se17",
   "regions_extra": [],
   "name_prefixes": [
    "SE17"
   ],
   "naming": {
    "format": "SE[kommunkod]-[Plats]",
    "format_en": "SE[municipality code]-[Place]",
    "example": "SE1780-KarlstadREP",
    "group": "Värmland Mesh"
   }
  },
  "18": {
   "name": "Örebro län",
   "short": "Örebro",
   "scope": "se18",
   "scope_status": "uppmatt",
   "iata": "ORB",
   "home_regions": [
    "se18"
   ],
   "municipality_prefix": "se18",
   "regions_extra": [],
   "name_prefixes": [
    "SE18"
   ],
   "naming": null
  },
  "19": {
   "name": "Västmanlands län",
   "short": "Västmanland",
   "scope": "se-vml",
   "scope_status": "forslag",
   "iata": "VST",
   "home_regions": [
    "se-vml"
   ],
   "municipality_prefix": "se19",
   "regions_extra": [],
   "name_prefixes": [
    "SE-VML",
    "SE19"
   ],
   "naming": null
  },
  "20": {
   "name": "Dalarnas län",
   "short": "Dalarna",
   "scope": "se20",
   "scope_status": "uppmatt",
   "iata": "BLE",
   "home_regions": [
    "se20"
   ],
   "municipality_prefix": "se20",
   "regions_extra": [],
   "name_prefixes": [
    "SE20"
   ],
   "naming": null
  },
  "21": {
   "name": "Gävleborgs län",
   "short": "Gävleborg",
   "scope": "se-gav",
   "scope_status": "forslag",
   "iata": "GVX",
   "home_regions": [
    "se-gav"
   ],
   "municipality_prefix": "se21",
   "regions_extra": [],
   "name_prefixes": [
    "SE-GAV",
    "SE21"
   ],
   "naming": null
  },
  "22": {
   "name": "Västernorrlands län",
   "short": "Västernorrland",
   "scope": "se-vnl",
   "scope_status": "forslag",
   "iata": "SDL",
   "home_regions": [
    "se-vnl"
   ],
   "municipality_prefix": "se22",
   "regions_extra": [],
   "name_prefixes": [
    "SE-VNL",
    "SE22"
   ],
   "naming": null
  },
  "23": {
   "name": "Jämtlands län",
   "short": "Jämtland",
   "scope": "se23",
   "scope_status": "uppmatt",
   "iata": "OSD",
   "home_regions": [
    "se23"
   ],
   "municipality_prefix": "se23",
   "regions_extra": [],
   "name_prefixes": [
    "SE23"
   ],
   "naming": null
  },
  "24": {
   "name": "Västerbottens län",
   "short": "Västerbotten",
   "scope": "se-vbt",
   "scope_status": "forslag",
   "iata": "UME",
   "home_regions": [
    "se-vbt"
   ],
   "municipality_prefix": "se24",
   "regions_extra": [],
   "name_prefixes": [
    "SE-VBT",
    "SE24"
   ],
   "naming": null
  },
  "25": {
   "name": "Norrbottens län",
   "short": "Norrbotten",
   "scope": "se-nbt",
   "scope_status": "forslag",
   "iata": "LLA",
   "home_regions": [
    "se-nbt"
   ],
   "municipality_prefix": "se25",
   "regions_extra": [],
   "name_prefixes": [
    "SE-NBT",
    "SE25"
   ],
   "naming": null
  },
  "01": {
   "name": "Stockholms län",
   "short": "Stockholm",
   "scope": "se-sth",
   "scope_status": "forslag",
   "iata": "STO",
   "home_regions": [
    "se-sth"
   ],
   "municipality_prefix": "se01",
   "regions_extra": [],
   "name_prefixes": [
    "SE-STH",
    "SE01"
   ],
   "naming": null
  },
  "03": {
   "name": "Uppsala län",
   "short": "Uppsala",
   "scope": "se-upp",
   "scope_status": "forslag",
   "iata": "STO",
   "home_regions": [
    "se-upp"
   ],
   "municipality_prefix": "se03",
   "regions_extra": [],
   "name_prefixes": [
    "SE-UPP",
    "SE03"
   ],
   "naming": null
  },
  "04": {
   "name": "Södermanlands län",
   "short": "Södermanland",
   "scope": "se-sor",
   "scope_status": "forslag",
   "iata": "NYO",
   "home_regions": [
    "se-sor"
   ],
   "municipality_prefix": "se04",
   "regions_extra": [],
   "name_prefixes": [
    "SE-SOR",
    "SE04"
   ],
   "naming": null
  },
  "05": {
   "name": "Östergötlands län",
   "short": "Östergötland",
   "scope": "se05",
   "scope_status": "uppmatt",
   "iata": "LPI",
   "home_regions": [
    "se05"
   ],
   "municipality_prefix": "se05",
   "regions_extra": [],
   "name_prefixes": [
    "SE05"
   ],
   "naming": null
  },
  "06": {
   "name": "Jönköpings län",
   "short": "Jönköping",
   "scope": "se-jkp",
   "scope_status": "lokalt",
   "iata": "JKG",
   "home_regions": [
    "se-jkp"
   ],
   "municipality_prefix": "se06",
   "regions_extra": [],
   "name_prefixes": [
    "SE-JKP",
    "SE06"
   ],
   "naming": null
  },
  "07": {
   "name": "Kronobergs län",
   "short": "Kronoberg",
   "scope": "se-kro",
   "scope_status": "forslag",
   "iata": "VXO",
   "home_regions": [
    "se-kro"
   ],
   "municipality_prefix": "se07",
   "regions_extra": [],
   "name_prefixes": [
    "SE-KRO",
    "SE07"
   ],
   "naming": null
  },
  "08": {
   "name": "Kalmar län",
   "short": "Kalmar",
   "scope": "se08",
   "scope_status": "uppmatt",
   "iata": "KLR",
   "home_regions": [
    "se08",
    "se0880"
   ],
   "municipality_prefix": "se08",
   "regions_extra": [
    {
     "scope": "se0880",
     "note": "Kalmar kommun",
     "note_en": "Kalmar Municipality"
    }
   ],
   "name_prefixes": [
    "SE08"
   ],
   "naming": {
    "format": "SE-{kommunförkortning}-{beskrivning}",
    "format_en": "SE-{municipality abbreviation}-{description}",
    "example": "SE-KAM-Fjolebro",
    "group": "Kalmar-Mesh"
   }
  },
  "09": {
   "name": "Gotlands län",
   "short": "Gotland",
   "scope": "se-gtl",
   "scope_status": "forslag",
   "iata": "VBY",
   "home_regions": [
    "se-gtl"
   ],
   "municipality_prefix": "se09",
   "regions_extra": [],
   "name_prefixes": [
    "SE-GTL",
    "SE09"
   ],
   "naming": null
  }
 }
});
