export function greet(name: string): string {
  return `Hello, ${name}!`;
}

export class Greeter {
  private name: string;

  constructor(name: string) {
    this.name = name;
  }

  greet(): string {
    return greet(this.name);
  }

  greetFormal(): string {
    return `Good day, ${this.name}.`;
  }
}
