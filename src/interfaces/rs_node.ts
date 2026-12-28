export type RSItem = {
  body?: string | object | ArrayBuffer | ArrayBufferView | false;
  contentType?: string;
  contentLength?: number;
  revision?: string;
  timestamp?: number;
  itemsMap?: { [key: string]: any; };
  /** This browser uploaded this version. */
  uploaded?: boolean;
  previousBody?: string | object | ArrayBuffer | ArrayBufferView | false;
  previousContentType?: string;
}

export type RSNode = {
  path: string;
  common?: RSItem;
  local?: RSItem;
  remote?: RSItem;
  push?: RSItem & {
    operation?: {
      version?: 1;
      id: string;
      destination: string;
      base: RSItem;
      owned: boolean;
      state?: 'pending' | 'interrupted' | 'conflict';
      observed?: RSItem;
      /** The request ended with an error, so it cannot reach the storage any more. */
      failed?: boolean;
    };
  };
};

export type RSNodes = {
  [key: string]: RSNode;
};

export type ProcessNodes = {
  (nodePaths: string[], nodes: RSNodes): RSNodes;
}
